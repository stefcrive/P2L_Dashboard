// Hosted roll-out of the same additive schema that offline PGlite installs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { Client } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';

const root = fileURLToPath(new URL('../', import.meta.url));
const [mode, backup, copy] = process.argv.slice(2);
const test = mode === '--test',
  apply = mode === '--apply';
const read = (...parts) => readFileSync(path.join(root, ...parts), 'utf8');
const hash = (text) => createHash('sha256').update(text).digest('hex');
const schema = read('frontend/src/lib/knowledge/schema.ts')
  .replaceAll('\r\n', '\n')
  .split(String.fromCharCode(96))[1];
const start = schema.indexOf('-- Knowledge retrieval and recovery v8.');
assert(
  start > 0 && schema.trimEnd().endsWith('ON CONFLICT (version) DO NOTHING;')
);
const sql = schema.slice(start).split('-- ISOGEOCHEM research v9.')[0];
assert(['--test', '--apply', '--check'].includes(mode));
let proofFile, proof;
if (test || apply) {
  assert(/^cloud-[0-9TZ-]+$/.test(backup));
  const base = path.join('.local-data/backups', backup);
  const manifest = read(base, 'manifest.json');
  assert.equal(
    JSON.parse(read(base, 'verified.json')).manifestSha256,
    hash(manifest)
  );
  proofFile = path.join(root, '.local-data/restores', backup + '-v8.json');
  proof = hash(sql + hash(manifest));
  if (apply) {
    assert.equal(JSON.parse(readFileSync(proofFile, 'utf8')).proof, proof);
    assert(
      Date.now() - Date.parse(JSON.parse(manifest).createdAt) < 86400000,
      'A fresh verified backup is required'
    );
  }
}
async function connect() {
  if (test) {
    assert(copy.startsWith(backup + '-') && /^cloud-[0-9TZ-]+$/.test(copy));
    const dataDir = path.join(root, '.local-data/restores', copy);
    assert(readFileSync(path.join(dataDir, 'PG_VERSION')).length);
    return PGlite.create(dataDir, { extensions: { vector, pg_trgm } });
  }
  const url = parseEnv(read('.env.cloud.local')).DATABASE_URL;
  assert(url);
  const pg = new Client({
    connectionString: url,
    connectionTimeoutMillis: 15000,
  });
  await pg.connect();
  return pg;
}
async function run() {
  const db = await connect();
  const exec = (s) => (test ? db.exec(s) : db.query(s));
  const one = async (s) => (await db.query(s)).rows[0];
  const snapshot = () =>
    one(`SELECT
   (SELECT count(*)::int FROM kb.chunks) chunks,
   (SELECT count(*)::int FROM kb.visible_chunks) visible,
   (SELECT count(*)::int FROM kb.ingestion_jobs WHERE status IN ('queued','running')) busy,
   (SELECT count(*)::int FROM kb.ingestion_jobs WHERE status='paused') paused,
   (SELECT count(*)::int FROM kb.review_items) reviews,
   (SELECT count(*)::int FROM kb.visible_chunks c JOIN kb.review_items r ON c.message_id=r.message_id WHERE r.status<>'kept') blocked`);
  try {
    await exec(mode === '--check' ? 'BEGIN READ ONLY' : 'BEGIN');
    await exec("SET LOCAL lock_timeout='3s';SET LOCAL statement_timeout='90s'");
    const version = Number(
      (await one('SELECT max(version) v FROM kb.schema_migrations')).v
    );
    assert(
      test ? [7, 8].includes(version) : version === (apply ? 7 : 8),
      'Unexpected schema version'
    );
    const before = await snapshot();
    if (test || apply) {
      assert.equal(before.busy, 0, 'Ingestion is active');
      await exec(sql);
      await exec('ANALYZE kb.bm25_documents');
    }
    const after = await snapshot();
    const result =
      await one(`SELECT (SELECT max(version) FROM kb.schema_migrations) AS version,
     count(*)::int AS indexed,
     (SELECT count(*)::int FROM kb.embedding_batches) AS checkpoints,
     pg_total_relation_size('kb.bm25_documents')::bigint AS bytes FROM kb.bm25_documents`);
    assert.deepEqual(before, after);
    assert.equal(after.blocked, 0);
    assert.equal(result.version, 8);
    assert.equal(result.indexed, after.chunks);
    assert.equal(
      (
        await one(
          "SELECT count(*)::int n FROM kb.lexical_tokens('δ13C 1009450') t WHERE t IN ('d13c','1009450')"
        )
      ).n,
      2
    );
    await exec('COMMIT');
    if (test)
      writeFileSync(proofFile, JSON.stringify({ proof }), { mode: 0o600 });
    console.log(mode, { ...after, ...result });
  } catch (e) {
    await exec('ROLLBACK');
    throw e;
  } finally {
    if (test) await db.close();
    else await db.end();
  }
}
run().catch((e) => {
  console.error('Knowledge v8 check failed', e.code, e.message.slice(0, 200));
  process.exitCode = 1;
});
