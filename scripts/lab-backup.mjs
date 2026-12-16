// Run outside a Vercel request. The only restore target is a new, isolated PGlite instance.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createGzip, createGunzip } from 'node:zlib';
import { get } from '@vercel/blob';
import { Client } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = path.join(root, '.local-data', 'backups');
const sha = () => createHash('sha256');
const quoted = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name))
    throw Error('Unexpected database identifier');
  return '"' + name + '"';
};
const tableName = (name) => {
  if (!/^(public|app_local|kb)\.[a-z_][a-z0-9_]*$/.test(name))
    throw Error('Unexpected table');
  return name.split('.').map(quoted).join('.');
};

async function checksum(file) {
  const hash = sha();
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest('hex');
}
async function databaseSnapshot(db, dir) {
  const tables = [];
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const catalog = (
      await db.query(`
      SELECT table_schema||'.'||table_name AS name,
             array_agg(column_name::text ORDER BY ordinal_position) AS cols
      FROM information_schema.columns
      WHERE table_schema IN ('app_local','public','kb') AND is_generated='NEVER'
        AND (table_schema,table_name) IN (SELECT schemaname,tablename FROM pg_tables)
      GROUP BY 1 ORDER BY 1`)
    ).rows;
    const edges = (
      await db.query(`SELECT conrelid::regclass::text child, confrelid::regclass::text parent
      FROM pg_constraint WHERE contype='f' AND conrelid<>confrelid`)
    ).rows;
    const qualify = (s) => (s.includes('.') ? s : 'public.' + s);
    while (catalog.length) {
      const ready = catalog.find(
        (t) =>
          !edges.some(
            (e) =>
              qualify(e.child) === t.name &&
              catalog.some((other) => qualify(e.parent) === other.name)
          )
      );
      if (!ready) throw Error('Circular schema dependencies');
      catalog.splice(catalog.indexOf(ready), 1);
      const { name, cols } = ready;
      const file = path.join(dir, name + '.jsonl.gz');
      const sequence =
        cols.includes('id') &&
        (
          await db.query("SELECT pg_get_serial_sequence($1,'id') AS seq", [
            name,
          ])
        ).rows[0]?.seq;
      let lastValue = null;
      if (sequence)
        lastValue = (
          await db.query('SELECT last_value::text FROM ' + tableName(sequence))
        ).rows[0].last_value;
      await db.query(
        'DECLARE snapshot_rows NO SCROLL CURSOR FOR SELECT row_to_json(r)::text AS payload FROM (SELECT ' +
          cols.map(quoted).join(',') +
          ' FROM ' +
          tableName(name) +
          ') r'
      );
      let count = 0;
      async function* rows() {
        while (true) {
          const batch = (await db.query('FETCH FORWARD 100 FROM snapshot_rows'))
            .rows;
          if (!batch.length) return;
          count += batch.length;
          for (const row of batch) yield row.payload + '\n';
        }
      }
      await pipeline(
        rows(),
        createGzip({ level: 3 }),
        createWriteStream(file, { flags: 'wx', mode: 0o600 })
      );
      await db.query('CLOSE snapshot_rows');
      tables.push({ name, cols, count, lastValue, hash: await checksum(file) });
    }
    const references = (
      await db.query(`SELECT reference FROM kb.cloud_files
      UNION SELECT absolute_path FROM public.client_documents WHERE absolute_path LIKE 'blob://%'
      UNION SELECT a->>'blob_reference' FROM public.sample_queue_items q,
        jsonb_array_elements(q.attachments) a WHERE a->>'blob_reference' IS NOT NULL`)
    ).rows;
    return {
      format: 1,
      createdAt: new Date().toISOString(),
      tables,
      blobs: references.map((r) => {
        if (!/^blob:\/\/[a-f0-9]{64}$/.test(r.reference))
          throw Error('Unknown document reference');
        return r.reference.slice(7);
      }),
    };
  } finally {
    await db.query('ROLLBACK');
  }
}

async function copyDocuments(dir, manifest, token) {
  const folder = path.join(dir, 'documents');
  await mkdir(folder, { recursive: true });
  let next = 0;
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      while (next < manifest.blobs.length) {
        const digest = manifest.blobs[next++];
        if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('Invalid object key');
        const file = path.join(folder, digest);
        if ((await checksum(file).catch(() => null)) === digest) continue;
        for (let attempt = 0; ; attempt++) {
          try {
            const result = await get('documents/' + digest, {
              access: 'private',
              token,
            });
            if (result?.statusCode !== 200) throw Error('Blob unavailable');
            await pipeline(
              result.stream,
              createWriteStream(file + '.part', { mode: 0o600 })
            );
            if ((await checksum(file + '.part')) !== digest)
              throw Error('Blob hash mismatch');
            await rename(file + '.part', file);
            break;
          } catch (error) {
            if (attempt >= 3) throw error;
            await new Promise((resolve) =>
              setTimeout(resolve, 1000 * 2 ** attempt)
            );
          }
        }
      }
    })
  );
}
async function capture() {
  const env = parseEnv(
    await readFile(path.join(root, '.env.cloud.local'), 'utf8')
  );
  if (!env.DATABASE_URL || !env.BLOB_READ_WRITE_TOKEN)
    throw Error('Missing cloud configuration');
  const dir = path.join(
    destination,
    'cloud-' + new Date().toISOString().replace(/[:.]/g, '-')
  );
  await mkdir(destination, { recursive: true });
  await mkdir(dir, { mode: 0o700 });
  console.log('Snapshot directory', dir);
  const db = new Client({
    connectionString: env.DATABASE_URL,
    connectionTimeoutMillis: 15000,
  });
  await db.connect();
  let manifest;
  try {
    manifest = await databaseSnapshot(db, dir);
  } finally {
    await db.end();
  }
  await writeFile(
    path.join(dir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
    { flag: 'wx', mode: 0o600 }
  );
  console.log(
    'Database exported. Copying',
    manifest.blobs.length,
    'unique objects.'
  );
  await copyDocuments(dir, manifest, env.BLOB_READ_WRITE_TOKEN);
  return dir;
}

async function restore(dir, keepCopy = false) {
  const started = Date.now();
  const manifest = JSON.parse(
    await readFile(path.join(dir, 'manifest.json'), 'utf8')
  );
  if (manifest.format !== 1) throw Error('Unsupported backup format');
  for (const digest of manifest.blobs) {
    if (
      !/^[a-f0-9]{64}$/.test(digest) ||
      (await checksum(path.join(dir, 'documents', digest))) !== digest
    )
      throw Error('Missing or corrupt object');
  }
  let dataDir;
  if (keepCopy) {
    const parent = path.join(root, '.local-data', 'restores');
    await mkdir(parent, { recursive: true });
    dataDir = path.join(parent, path.basename(dir) + '-' + Date.now());
    await mkdir(dataDir, { mode: 0o700 });
    console.log('New isolated restore directory', dataDir);
  }
  const db = await PGlite.create({ dataDir, extensions: { pg_trgm, vector } });
  try {
    // Load only trusted schema definitions from this checkout.
    for (const folder of ['local-db', 'knowledge']) {
      const schema = await readFile(
        path.join(root, 'frontend/src/lib', folder, 'schema.ts'),
        'utf8'
      );
      await db.exec(schema.split('`')[1]);
    }
    await db.exec(
      'CREATE TABLE IF NOT EXISTS kb.cloud_files(path text PRIMARY KEY,reference text NOT NULL)'
    );
    await db.exec(
      await readFile(
        path.join(
          root,
          'supabase/migrations/20261215210000_atomic_lab_writes.sql'
        ),
        'utf8'
      )
    );
    const names = manifest.tables.map((t) => tableName(t.name));
    if (
      ![
        'public.clients',
        'public.result_measurements',
        'kb.chunks',
        'kb.cloud_files',
      ].every((n) => names.includes(tableName(n)))
    )
      throw Error('Incomplete manifest');
    await db.exec('TRUNCATE ' + names.join(',') + ' RESTART IDENTITY CASCADE');
    for (const t of manifest.tables) {
      const table = tableName(t.name);
      const file = path.join(dir, t.name + '.jsonl.gz');
      if ((await checksum(file)) !== t.hash)
        throw Error('Table checksum failed for ' + t.name);
      const columns = t.cols.map(quoted).join(',');
      await db.transaction(async (tx) => {
        await tx.exec('ALTER TABLE ' + table + ' DISABLE TRIGGER USER');
        let batch = [];
        const flush = async () => {
          if (!batch.length) return;
          await tx.query(
            'INSERT INTO ' +
              table +
              ' (' +
              columns +
              ') OVERRIDING SYSTEM VALUE SELECT ' +
              columns +
              ' FROM json_populate_recordset(NULL::' +
              table +
              ', $1::json)',
            ['[' + batch.join(',') + ']']
          );
          batch = [];
        };
        const input = createReadStream(file).pipe(createGunzip());
        for await (const line of createInterface({
          input,
          crlfDelay: Infinity,
        })) {
          batch.push(line);
          if (batch.length >= 100) await flush();
        }
        await flush();
        await tx.exec('ALTER TABLE ' + table + ' ENABLE TRIGGER USER');
        const count = (await tx.query('SELECT count(*)::int n FROM ' + table))
          .rows[0].n;
        if (count !== t.count)
          throw Error('Restore count mismatch for ' + t.name);
        if (t.lastValue !== null) {
          const sequence = (
            await tx.query("SELECT pg_get_serial_sequence($1,'id') AS seq", [
              t.name,
            ])
          ).rows[0].seq;
          await tx.query(
            'SELECT setval($1::regclass,greatest($2::bigint,coalesce(max(id),1)),true) FROM ' +
              table,
            [sequence, t.lastValue]
          );
          const check = await tx.query(
            'SELECT last_value>=greatest($1::bigint,(SELECT max(id) FROM ' +
              table +
              ')) AS valid FROM ' +
              tableName(sequence),
            [t.lastValue]
          );
          if (!check.rows[0].valid)
            throw Error('Sequence mismatch for ' + t.name);
        }
      });
    }
    const mismatches = (
      await db.query(`SELECT count(*)::int n FROM client_result_files f
      WHERE f.row_count<>(SELECT count(*) FROM result_measurements r WHERE r.result_file_id=f.id AND r.client_id=f.client_id)`)
    ).rows[0].n;
    if (mismatches) throw Error('Measurement counts disagree');
    const refs = (
      await db.query(`SELECT reference FROM kb.cloud_files
      UNION SELECT absolute_path FROM public.client_documents WHERE absolute_path LIKE 'blob://%'
      UNION SELECT a->>'blob_reference' FROM public.sample_queue_items q,
        jsonb_array_elements(q.attachments) a WHERE a->>'blob_reference' IS NOT NULL`)
    ).rows;
    const keys = new Set(manifest.blobs);
    if (
      refs.length !== keys.size ||
      refs.some((r) => !keys.has(r.reference.slice(7)))
    )
      throw Error('Unresolved document reference');
    const summary = (await db.query('SELECT public.p2l_summary() AS data'))
      .rows[0].data;
    const book = (
      await db.query(`SELECT d.absolute_path FROM public.client_result_files f
      JOIN public.client_documents d ON f.source_document_id=d.id
      WHERE d.absolute_path LIKE 'blob://%' AND lower(d.file_name) LIKE '%.xlsx' LIMIT 1`)
    ).rows[0];
    const pdf = (
      await db.query(`SELECT s.sha256 FROM kb.sources s JOIN kb.chunks c ON c.source_id=s.id
      WHERE lower(s.source_name) LIKE '%.pdf' AND s.status<>'obsolete' AND c.embedding IS NOT NULL
      ORDER BY s.byte_size DESC LIMIT 1`)
    ).rows[0];
    if (!book || !pdf || !keys.has(pdf.sha256))
      throw Error('Missing workbook or indexed PDF');
    const XLSX = await import('xlsx');
    const workbook = XLSX.read(
      await readFile(path.join(dir, 'documents', book.absolute_path.slice(7))),
      { type: 'buffer' }
    );
    if (!workbook.SheetNames.length) throw Error('No workbook sheets');
    const { PDFParse } = await import('pdf-parse');
    const parser = new PDFParse({
      data: new Uint8Array(
        await readFile(path.join(dir, 'documents', pdf.sha256))
      ),
    });
    let pages;
    try {
      pages = (await parser.getInfo()).total;
    } finally {
      await parser.destroy();
    }
    if (!pages) throw Error('Unreadable PDF');
    const verification = {
      workbooks: summary.metrics.workbooks,
      measurements: summary.metrics.measurements,
      sampleWorkbookSheets: workbook.SheetNames.length,
      samplePdfPages: pages,
      verifiedAt: new Date().toISOString(),
      seconds: (Date.now() - started) / 1000,
      tables: names.length,
      rows: manifest.tables.reduce((s, t) => s + t.count, 0),
      blobs: keys.size,
      manifestSha256: await checksum(path.join(dir, 'manifest.json')),
    };
    await writeFile(
      path.join(dir, 'verified.json'),
      JSON.stringify(verification, null, 2)
    );
    console.log('Verified isolated restore', verification);
  } finally {
    await db.close();
  }
}

async function main() {
  const [command, folder] = process.argv.slice(2);
  if (command === 'capture') return restore(await capture());
  if (
    !['verify', 'resume', 'restore-copy'].includes(command) ||
    !/^cloud-[0-9TZ-]+$/.test(folder ?? '')
  )
    throw Error(
      'Use capture, verify <cloud-folder>, restore-copy <cloud-folder> or resume <cloud-folder>'
    );
  const dir = path.join(destination, folder);
  if (command === 'resume') {
    const env = parseEnv(
      await readFile(path.join(root, '.env.cloud.local'), 'utf8')
    );
    await copyDocuments(
      dir,
      JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')),
      env.BLOB_READ_WRITE_TOKEN
    );
  }
  return restore(dir, command === 'restore-copy');
}
main().catch((error) => {
  console.error(
    'Backup failed',
    error.code ?? '',
    error.message?.split('\n')[0]?.slice(0, 140)
  );
  process.exitCode = 1;
});
