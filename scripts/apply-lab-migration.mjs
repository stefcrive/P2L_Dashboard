// One-time Neon rollout. Default is read-only. Only stamp fingerprints if
// both the source bytes and the complete row set match the verified restore.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { gunzipSync } from 'node:zlib';
import ts from 'typescript';
import { Client } from 'pg';

const root = fileURLToPath(new URL('../', import.meta.url));
const [folder, mode = '--check'] = process.argv.slice(2);
if (
  !/^cloud-[0-9TZ-]+$/.test(folder ?? '') ||
  !['--check', '--apply'].includes(mode)
)
  throw Error('Use <cloud-folder> [--check|--apply]');
const dir = path.join(root, '.local-data', 'backups', folder);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const file = (name) => readFileSync(path.join(dir, name));
const manifest = JSON.parse(file('manifest.json'));
const proof = JSON.parse(file('verified.json'));
const require = createRequire(import.meta.url);
function restoreTable(name) {
  const bytes = file('public.' + name + '.jsonl.gz');
  if (
    sha(bytes) !==
    manifest.tables.find((t) => t.name === 'public.' + name)?.hash
  )
    throw Error('Export digest mismatch');
  return gunzipSync(bytes)
    .toString()
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function verifyImports() {
  if (
    proof.manifestSha256 !== sha(file('manifest.json')) ||
    !proof.samplePdfPages ||
    !proof.sampleWorkbookSheets ||
    proof.blobs !== manifest.blobs.length ||
    proof.tables !== manifest.tables.length ||
    !(Date.now() - Date.parse(manifest.createdAt) < 86400000)
  )
    throw Error('A fresh, verified restore is required.');
  const parser = {};
  const src = readFileSync(
    path.join(root, 'frontend/src/lib/results/parser.ts'),
    'utf8'
  );
  const code = ts.transpileModule(src, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
  new Function('exports', 'require', code)(parser, (name) =>
    name === 'server-only' ? {} : require(name)
  );
  const measurements = restoreTable('result_measurements');
  const docs = restoreTable('client_documents');
  const files = restoreTable('client_result_files');
  const fields = [
    'identifier_1',
    'identifier_2',
    'identifier_2_order',
    'species',
    'd13c_value',
    'd13c_uncertainty',
    'd18o_value',
    'd18o_uncertainty',
    'corrected_d13c',
    'corrected_d18o',
    'method',
    'observation',
    'source_sheet',
    'source_row',
  ];
  if (
    files.length !== proof.workbooks ||
    measurements.length !== proof.measurements
  )
    throw Error('Unexpected result counts.');
  const headers = files.map((f) => {
    const doc = docs.find((d) => d.id === f.source_document_id);
    if (
      !/^[a-f0-9]{64}$/.test(doc.content_sha256) ||
      doc.absolute_path !== 'blob://' + doc.content_sha256
    )
      throw Error('Missing workbook reference');
    const bytes = file('documents/' + doc.content_sha256);
    if (sha(bytes) !== doc.content_sha256)
      throw Error('Workbook checksum mismatch');
    const parsed = parser.parseResultWorkbook(bytes, doc.file_name);
    const existing = measurements.filter((m) => m.result_file_id === f.id);
    if (
      existing.length !== f.row_count ||
      parsed.measurements.length !== f.row_count ||
      parsed.identifier1Count !== f.identifier_1_count ||
      parsed.speciesCount !== f.species_count
    )
      throw Error('Workbook totals differ');
    const byRow = new Map(
      existing.map((m) => [JSON.stringify([m.source_sheet, m.source_row]), m])
    );
    for (const m of parsed.measurements) {
      const key = JSON.stringify([m.sourceSheet, m.sourceRow]);
      const row = byRow.get(key);
      if (
        !row ||
        row.client_id !== doc.client_id ||
        !fields.every(
          (column) =>
            row[column] ===
            m[column.replace(/_(.)/g, (_, ch) => ch.toUpperCase())]
        )
      )
        throw Error('Measurement values differ');
      byRow.delete(key);
    }
    return {
      id: f.id,
      digest: doc.content_sha256,
      updated_at: f.updated_at,
      client_id: f.client_id,
    };
  });
  return { headers, measurements };
}

async function run() {
  const { headers, measurements } = verifyImports();
  const env = parseEnv(
    readFileSync(path.join(root, '.env.cloud.local'), 'utf8')
  );
  const client = new Client({
    connectionString: env.DATABASE_URL,
    connectionTimeoutMillis: 15000,
  });
  const apply = mode === '--apply';
  const sql = readFileSync(
    path.join(root, 'supabase/migrations/20261215210000_atomic_lab_writes.sql'),
    'utf8'
  );
  const bytes = [
    ...manifest.tables.map((t) => t.name + '.jsonl.gz'),
    ...manifest.blobs.map((k) => 'documents/' + k),
  ].reduce((n, p) => n + statSync(path.join(dir, p)).size, 0);
  await client.connect();
  try {
    await client.query(
      apply ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    );
    await client.query(
      "SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='20s'"
    );
    const check = async (query, params = []) =>
      (await client.query(query, params)).rows[0];
    const version = (
      await check('SELECT max(version) AS v FROM app_local.schema_migrations')
    ).v;
    if (version !== 14)
      throw Error('Expected the pre-migration schema at version 14');
    if (apply) {
      await client.query(sql);
      await client.query(
        'LOCK TABLE public.result_measurements,public.client_documents IN SHARE MODE'
      );
    }
    const matched = await check(
      `SELECT
   (SELECT count(*)::int FROM client_result_files) total,
   (SELECT count(*)::int FROM result_measurements) n,
   (SELECT count(*)::int FROM jsonb_to_recordset($1::jsonb) AS h(id uuid,digest text,updated_at timestamptz,client_id uuid)
      JOIN client_result_files f ON f.id=h.id AND f.updated_at=h.updated_at AND f.client_id=h.client_id
      JOIN client_documents d ON d.id=f.source_document_id AND d.content_sha256=h.digest AND d.absolute_path='blob://'||h.digest AND d.client_id=f.client_id) books,
   (SELECT count(*)::int FROM jsonb_populate_recordset(NULL::public.result_measurements,$2::jsonb) m
     JOIN public.result_measurements r ON m.id=r.id AND r IS NOT DISTINCT FROM m) AS identical,
   (SELECT tgenabled='O' FROM pg_trigger WHERE tgrelid='client_result_files'::regclass AND tgname='client_result_files_set_updated_at') AS enabled`,
      [JSON.stringify(headers), JSON.stringify(measurements)]
    );
    console.log('Fingerprint checks', matched);
    if (
      !matched.enabled ||
      matched.n !== measurements.length ||
      matched.identical !== matched.n ||
      matched.books !== matched.total ||
      matched.books !== headers.length
    )
      throw Error('Live data changed since restore');
    if (!apply) {
      await client.query('ROLLBACK');
      return;
    }
    // The table is exclusively locked by ALTER TABLE until commit. Preserve
    // original workbook dates and re-enable the timestamp trigger before release.
    await client.query(
      'ALTER TABLE public.client_result_files DISABLE TRIGGER client_result_files_set_updated_at'
    );
    await client.query(`UPDATE public.client_result_files f SET imported_sha256=d.content_sha256,parser_version=1
    FROM public.client_documents d WHERE d.id=f.source_document_id AND f.parser_version IS NULL`);
    await client.query(
      'ALTER TABLE public.client_result_files ENABLE TRIGGER client_result_files_set_updated_at'
    );
    await client.query(
      "INSERT INTO app_local.schema_migrations(version,description) VALUES (15,'Atomic lab writes and import fingerprints')"
    );
    const stale =
      await client.query(`UPDATE public.backup_records SET status='failed',verified=false,completed_at=now(),
    notes=concat_ws(' ',notes,'Reconciled an abandoned export. No completion was recorded.')
    WHERE status='running' AND system_name='P2L Dashboard' AND backup_type='database' AND started_at<now()-interval '24 hours' AND completed_at IS NULL`);
    await client.query(
      `INSERT INTO public.backup_records(system_name,backup_type,status,started_at,completed_at,destination,size_bytes,verified,notes)
    VALUES('P2L Dashboard','full','verified',$1,$2,$3,$4,true,$5)`,
      [
        manifest.createdAt,
        proof.verifiedAt,
        'offline://' + folder,
        bytes,
        'Isolated restore in ' +
          proof.seconds +
          ' seconds. ' +
          proof.tables +
          ' tables, ' +
          proof.rows +
          ' rows, ' +
          proof.blobs +
          ' documents. Manifest SHA256 ' +
          proof.manifestSha256,
      ]
    );
    const result =
      await check(`SELECT (SELECT count(*)::int FROM public.p2l_complete_imports WHERE parser_version=1) verified,
   (public.p2l_summary()#>>'{metrics,measurements}')::int measurements,
   (public.p2l_result_page('{}'::jsonb)->>'measurementCount')::int page_total,
   (SELECT tgenabled='O' FROM pg_trigger WHERE tgrelid='client_result_files'::regclass AND tgname='client_result_files_set_updated_at') enabled`);
    if (
      !result.enabled ||
      result.verified !== headers.length ||
      result.measurements !== measurements.length ||
      result.page_total !== measurements.length
    )
      throw Error('Migration validation failed');
    await client.query('COMMIT');
    console.log(
      'Migration committed',
      result,
      'abandoned exports reconciled',
      stale.rowCount
    );
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}
run().catch((e) => {
  console.error(
    'Migration failed',
    e.code ?? '',
    e.message.split('\n')[0].slice(0, 140)
  );
  process.exitCode = 1;
});
