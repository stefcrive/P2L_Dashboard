// Reconcile two immutable cleanup outputs. No source text is sent to a model.
// Preparation reads the verified export and writes only to the audit directory.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import ts from 'typescript';
import { Client } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';
import { parseMergedConversation as parseRaw } from './clean-isogeochem-corpus.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [mode, folder, backup, copy] = process.argv.slice(2);
function check(ok, message) {
  if (!ok) throw Error(message);
}
check(
  ['--prepare', '--test', '--apply', '--check'].includes(mode) &&
    /^\d{8}[-\w]*$/.test(folder ?? '') &&
    /^cloud-[0-9TZ-]+$/.test(backup ?? ''),
  'Use --prepare|--test|--apply|--check <audit-id> <cloud-folder> [restore-copy]'
);
const directory = path.join(root, '.local-data', 'knowledge-audits', folder);
const snapshot = path.join(root, '.local-data', 'backups', backup);
const read = (...paths) => readFileSync(path.join(...paths));
const json = (...paths) => JSON.parse(read(...paths));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const proof = json(snapshot, 'verified.json');
check(
  sha(read(snapshot, 'manifest.json')) === proof.manifestSha256,
  'Invalid backup proof'
);
const packageFile = path.join(directory, 'bindings.json.gz');
const summaryFile = path.join(directory, 'reconciliation.json');
const require = createRequire(import.meta.url);
function load(name) {
  const content = read(
    root,
    'frontend/src/lib/knowledge',
    name + '.ts'
  ).toString();
  const compiled = ts.transpileModule(content, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
  const result = {};
  new Function('require', 'exports', compiled)(
    (key) => (key.startsWith('./') ? load(key.slice(2)) : require(key)),
    result
  );
  return result;
}
function prepare() {
  const { parseMergedConversation } = load('parser');
  const reviewFile = read(snapshot, 'kb.review_items.jsonl.gz');
  check(
    sha(reviewFile) ===
      json(snapshot, 'manifest.json').tables.find(
        (t) => t.name === 'kb.review_items'
      ).hash,
    'Review snapshot changed'
  );
  const reviews = new Map();
  for (const line of gunzipSync(reviewFile).toString().trim().split('\n')) {
    const r = JSON.parse(line);
    if (r.origin !== 'cleanup_audit') continue;
    const key = r.source_path + '#' + r.source_ordinal;
    check(!reviews.has(key), 'Multiple prior reviews at one ordinal');
    reviews.set(key, {
      id: r.id,
      fingerprint: r.content_fingerprint,
      status: r.status,
      stable: r.stable_id,
    });
  }
  const files = [],
    bindings = [],
    versions = [],
    changes = [];
  const originals = new Map();
  const totals = {
    raw: 0,
    changedFiles: 0,
    changedBodies: 0,
    changedReviews: { kept: 0, pending: 0, quarantined: 0, skipped: 0 },
    newReviews: 0,
  };
  for (const ver of ['v1', 'v2']) {
    const active = ver === 'v1';
    const audit = path.join(directory, ver + '-audit');
    const manifest = json(audit, 'manifest.json');
    const manifest_sha256 = sha(read(audit, 'manifest.json'));
    const audit_sha256 = sha(read(audit, 'decisions.jsonl'));
    const version = 'isogeochem_cleanup_' + ver;
    check(manifest.cleanupVersion === version, 'Unexpected cleanup version');
    if (active)
      check(
        sha(read(root, 'cleanup_audit/manifest.json')) === manifest_sha256 &&
          sha(read(root, 'cleanup_audit/decisions.jsonl')) === audit_sha256,
        'Original audit changed'
      );
    const decisions = new Map();
    for (const line of read(audit, 'decisions.jsonl').toString().split('\n')) {
      if (!line) continue;
      const d = JSON.parse(line);
      check(
        d.cleanupVersion === version &&
          ['searchable', 'review', 'quarantine'].includes(d.lane) &&
          d.searchable === (d.lane !== 'quarantine'),
        'Invalid cleanup decision'
      );
      if (!decisions.has(d.sourceFile)) decisions.set(d.sourceFile, []);
      const entries = decisions.get(d.sourceFile);
      check(
        entries.length === d.sourceOrdinal,
        'Missing or repeated original ordinal'
      );
      entries.push({ lane: d.lane, stable: d.stableId });
    }
    let total = 0,
      retained = 0,
      review = 0;
    for (const file of manifest.fileManifest) {
      const name = file.fileName;
      check(
        path.basename(name) === name &&
          name.endsWith('.txt') &&
          decisions.has(name),
        'Unknown or duplicate file'
      );
      const source_path = 'Raw ISOGEOCHEM data/' + name;
      const raw = read(root, 'Raw ISOGEOCHEM data backup', name);
      const cleaned = active
        ? read(root, source_path)
        : read(directory, 'v2-clean', name);
      check(
        sha(raw) === file.sourceSha256 && sha(cleaned) === file.outputSha256,
        'Source hash mismatch'
      );
      const entries = decisions.get(name);
      decisions.delete(name);
      const parsed = parseMergedConversation(cleaned.toString());
      const rawRecords = active ? parseRaw(raw.toString()) : null;
      check(
        entries.length === file.parsedMessages &&
          parsed.length === file.retainedMessages &&
          (!active || rawRecords.length === entries.length),
        'Manifest counts differ'
      );
      const prior = originals.get(source_path);
      if (!active) {
        check(
          prior?.hash === file.sourceSha256 &&
            prior.entries.length === entries.length,
          'Original changed across versions'
        );
        if (prior.clean !== file.outputSha256) totals.changedFiles++;
      }
      let ordinal = 0,
        count = 0;
      const index = [];
      for (const [raw_ordinal, d] of entries.entries()) {
        const original = prior?.entries[raw_ordinal];
        check(
          d.stable ===
            (active ? rawRecords[raw_ordinal].stableId : original.stable),
          'Original identity mismatch'
        );
        total++;
        if (d.lane === 'quarantine') {
          if (!active)
            check(
              original.lane === 'quarantine',
              'A previous decision would change'
            );
          index.push(d);
          continue;
        }
        const m = parsed[ordinal];
        check(
          m && m.sourceOrdinal === ordinal,
          'Clean message ordinal mismatch'
        );
        const fingerprint = sha(
          m.subjectNormalized.trim().toLowerCase() + '\n' + m.cleanText.trim()
        );
        const ref = active
          ? reviews.get(source_path + '#' + ordinal)
          : original.review;
        if (active) {
          check(Boolean(ref) === (d.lane === 'review'), 'Review lane mismatch');
          if (ref)
            check(
              ref.stable === d.stable && ref.fingerprint === fingerprint,
              'Review identity mismatch'
            );
        } else {
          check(
            original.lane !== 'quarantine' && (!ref || d.lane === 'review'),
            'Rejected or reviewed text changed lanes'
          );
          if (original.fingerprint !== fingerprint) totals.changedBodies++;
        }
        if (d.lane === 'review') {
          const changed = !ref || ref.fingerprint !== fingerprint;
          if (changed) {
            if (ref) totals.changedReviews[ref.status]++;
            else totals.newReviews++;
            changes.push({
              source_path,
              raw_ordinal,
              source_ordinal: ordinal,
              review_id: ref?.id ?? null,
              prior: ref?.status ?? null,
              action:
                ref?.status === 'quarantined'
                  ? 'hold_quarantine'
                  : 'require_review',
            });
          }
          bindings.push({
            source_path,
            cleanup_version: version,
            raw_ordinal,
            source_ordinal: ordinal,
            stable_id: d.stable,
            fingerprint,
            review_id: ref?.id ?? null,
            requires_review: changed,
          });
          count++;
        }
        if (active) index.push({ ...d, fingerprint, review: ref });
        ordinal++;
      }
      check(
        ordinal === parsed.length && count === file.reviewMessages,
        'Unexpected file totals'
      );
      if (active)
        originals.set(source_path, {
          hash: file.sourceSha256,
          clean: file.outputSha256,
          entries: index,
        });
      else originals.delete(source_path);
      files.push({
        source_path,
        cleanup_version: version,
        active,
        retained: ordinal,
        review_count: count,
        raw_sha256: file.sourceSha256,
        clean_sha256: file.outputSha256,
        manifest_sha256,
        audit_sha256,
      });
      retained += ordinal;
      review += count;
    }
    check(
      !decisions.size &&
        manifest.files.output === manifest.fileManifest.length &&
        total === manifest.messages.input &&
        review === manifest.messages.review,
      'Unexpected audit totals'
    );
    if (active) {
      check(reviews.size === review, 'Unmatched review rows');
      totals.raw = total;
    } else
      check(
        originals.size === 0 && totals.raw === total,
        'Unmatched originals'
      );
    versions.push({
      version,
      files: manifest.fileManifest.length,
      retained,
      review,
      manifest_sha256,
      audit_sha256,
    });
  }
  const data = gzipSync(JSON.stringify({ files, bindings }));
  const summary = {
    versions,
    ...totals,
    backup: proof.manifestSha256,
    bindingsSha256: sha(data),
  };
  writeFileSync(packageFile, data, { mode: 0o600 });
  writeFileSync(
    path.join(directory, 'holds.jsonl'),
    changes.map((c) => JSON.stringify(c)).join('\n') + '\n',
    { mode: 0o600 }
  );
  writeFileSync(summaryFile, JSON.stringify(summary, null, 2), { mode: 0o600 });
  console.log(
    'Verified cleanup audit',
    totals,
    'decisions mapped',
    reviews.size
  );
}

async function install() {
  const summary = json(directory, 'reconciliation.json');
  const data = read(packageFile);
  check(
    sha(data) === summary.bindingsSha256 &&
      summary.backup === proof.manifestSha256,
    'Unverified mapping or backup'
  );
  const { files, bindings } = JSON.parse(gunzipSync(data));
  const schema = load('schema').KNOWLEDGE_SCHEMA_SQL;
  const sql = schema.slice(
    schema.indexOf('-- Knowledge publication policy v7.'),
    schema.indexOf('-- Knowledge retrieval and recovery v8.')
  );
  check(
    sql.startsWith('-- Knowledge publication policy v7.'),
    'Missing release SQL'
  );
  const digest = sha(sql + summary.bindingsSha256);
  const test = mode === '--test';
  const apply = mode === '--apply';
  if (apply) {
    check(
      json(directory, 'tested.json').digest === digest,
      'Test this release on a restored copy first'
    );
    check(
      Date.now() - Date.parse(json(snapshot, 'manifest.json').createdAt) <
        86400000,
      'Backup is older than one day'
    );
  }
  let db;
  if (test) {
    check(
      /^cloud-[0-9TZ-]+$/.test(copy ?? '') && copy.startsWith(backup + '-'),
      'Use a separate restore-copy directory'
    );
    const dest = path.join(root, '.local-data', 'restores', copy);
    check(read(dest, 'PG_VERSION').length > 0, 'Missing restored copy');
    db = await PGlite.create(dest, { extensions: { vector, pg_trgm } });
  } else {
    db = new Client({
      connectionString: parseEnv(read(root, '.env.cloud.local').toString())
        .DATABASE_URL,
      connectionTimeoutMillis: 15000,
    });
    await db.connect();
  }
  const exec = (s) => (test ? db.exec(s) : db.query(s));
  const one = async (s, p = []) => (await db.query(s, p)).rows[0];
  try {
    await exec(mode === '--check' ? 'BEGIN READ ONLY' : 'BEGIN');
    await exec(
      "SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'"
    );
    const v = Number(
      (await one('SELECT max(version) v FROM kb.schema_migrations')).v
    );
    check(
      mode === '--check'
        ? [7, 8].includes(v)
        : v === 6 || (test && [7, 8].includes(v)),
      'Unexpected knowledge schema version'
    );
    if (mode !== '--check') {
      await exec(sql);
      for (const [table, rows] of [
        ['cleanup_files', files],
        ['cleanup_bindings', bindings],
      ]) {
        for (let i = 0; i < rows.length; i += 1500)
          await db.query(
            'INSERT INTO kb.' +
              table +
              ' SELECT * FROM jsonb_populate_recordset(NULL::kb.' +
              table +
              ',$1::jsonb) ON CONFLICT DO NOTHING',
            [JSON.stringify(rows.slice(i, i + 1500))]
          );
      }
    }
    const state = await one(`SELECT
     (SELECT count(*)::int FROM kb.cleanup_files) files,
     (SELECT count(*)::int FROM kb.cleanup_files WHERE active) active,
     (SELECT count(*)::int FROM kb.cleanup_bindings) bindings,
     (SELECT count(*)::int FROM kb.cleanup_bindings b JOIN kb.cleanup_files f USING(source_path,cleanup_version)
       JOIN kb.review_items r ON r.id=b.review_id WHERE f.active AND NOT b.requires_review
       AND b.source_ordinal=r.source_ordinal AND b.source_path=r.source_path AND b.stable_id=r.stable_id
       AND b.fingerprint=r.content_fingerprint AND r.origin='cleanup_audit') aligned,
     (SELECT count(*)::int FROM kb.review_items WHERE origin='cleanup_audit') reviews,
     (SELECT count(*)::int FROM kb.cleanup_bindings WHERE requires_review) holds,
     (SELECT count(*)::int FROM kb.cleanup_bindings b JOIN kb.review_items r ON r.id=b.review_id
       WHERE b.requires_review AND r.status='quarantined') quarantines,
     (SELECT count(*)::int FROM kb.cleanup_files f JOIN kb.cloud_files c ON f.source_path=c.path
       AND c.reference='blob://'||f.clean_sha256 WHERE f.active AND f.cleanup_version='isogeochem_cleanup_v1') verified,
     (SELECT count(*)::int FROM kb.cleanup_bindings b JOIN kb.cleanup_files f USING(source_path,cleanup_version)
      JOIN kb.review_items r ON r.id=b.review_id JOIN kb.cloud_files c ON c.path=r.raw_source_path AND c.reference='blob://'||f.raw_sha256 WHERE f.active) AS verified_raw,
     (SELECT count(*)::int FROM kb.visible_chunks) visible,
     (SELECT count(*)::int FROM kb.visible_chunks c JOIN kb.review_items r ON r.message_id=c.message_id WHERE r.status<>'kept') blocked_hits,
     (SELECT count(*)::int FROM kb.ingestion_jobs WHERE status='paused') paused,
     (SELECT count(*)::int FROM kb.ingestion_jobs WHERE status IN ('running','queued')) busy`);
    console.log(mode, state);
    check(
      state.files === files.length &&
        state.active === summary.versions[0].files &&
        state.bindings === bindings.length &&
        state.aligned === state.reviews &&
        state.verified_raw === state.reviews &&
        state.aligned === summary.versions[0].review &&
        state.verified === state.active &&
        state.holds === bindings.filter((b) => b.requires_review).length &&
        state.blocked_hits === 0,
      'Visibility or archive check failed'
    );
    if (mode !== '--check')
      check(
        !state.busy && state.quarantines === summary.changedReviews.quarantined,
        'Review state changed. Reconcile again.'
      );
    await exec('COMMIT');
    if (test)
      writeFileSync(
        path.join(directory, 'tested.json'),
        JSON.stringify({ digest, state })
      );
  } catch (error) {
    await exec('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (test) await db.close();
    else await db.end();
  }
}
try {
  if (mode === '--prepare') prepare();
  else await install();
} catch (e) {
  console.error(
    'Reconciliation stopped',
    e.code ?? '',
    e.message.slice(0, 140)
  );
  process.exitCode = 1;
}
