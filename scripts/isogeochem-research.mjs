// Explicit operator tool. No model, embedding or legacy ingestion calls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { Client } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

const read = (name) => readFileSync(new URL('../' + name, import.meta.url));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const dir = '.local-data/knowledge-pilots/isogeochem-preparation/';
const digest =
  'a89419adea88f040b2eb6f32b77a85cf2552c6491f8a1fb6042908b29c4ce38f';
const schema = read('frontend/src/lib/knowledge/schema.ts')
  .toString()
  .split(String.fromCharCode(96))[1];
const start = schema.indexOf('-- ISOGEOCHEM research v9.');
assert(start > 0);
const sql = schema.slice(start);
const lines = (bytes) =>
  gunzipSync(bytes)
    .toString()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

export function selection() {
  const lock = read(dir + 'release.json');
  assert.equal(
    sha(lock),
    digest,
    'Unexpected preparation. Verify the new selection before changing the release digest.'
  );
  const { artifacts, prepared, activeVersion } = JSON.parse(lock);
  function checked(name) {
    const bytes = read(dir + name);
    assert.equal(sha(bytes), artifacts[name]);
    return bytes;
  }
  const files = JSON.parse(checked('file-plan.json'));
  const ready = lines(checked('ready.jsonl.gz'));
  assert.equal(ready.length, prepared);
  assert.equal(files.length, 664);
  const posts = [];
  for (const f of files) {
    assert.equal(
      f.path,
      'Raw ISOGEOCHEM data/merged_chunk_' + f.number + '.txt'
    );
    assert.equal(sha(read(f.path)), f.clean_sha256);
    const marks = [];
    for (const ord of f.allow) {
      const r = ready[posts.length];
      assert.equal(r.locator, 'T' + f.number + '-' + ord);
      assert(
        r.lane === 'ready' &&
          !r.reasons.length &&
          ['clear', 'kept'].includes(r.prior)
      );
      assert.equal(r.prior === 'kept', r.reviewId != null);
      assert.equal(
        sha(r.subject.trim().toLowerCase() + '\n' + r.body.trim()),
        r.fingerprint
      );
      marks.push(ord + ':' + r.fingerprint + '\n');
      posts.push({
        release: digest,
        locator: r.locator,
        source_path: f.path,
        source_sha: f.clean_sha256,
        source_ordinal: ord,
        raw_ordinal: r.raw,
        fingerprint: r.fingerprint,
        stable_id: r.stableId,
        review_id: r.reviewId,
        thread_key: r.thread,
        posted_at: r.date,
        subject: r.subject,
        body: r.body,
      });
    }
    assert.equal(sha(marks.join('')), f.stamp);
  }
  assert.equal(posts.length, prepared);
  return { posts, activeVersion, files };
}

async function insert(db, table, rows) {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]);
  assert(cols.every((x) => /^[a-z_][a-z0-9_]*$/.test(x)));
  for (let i = 0; i < rows.length; i += 400) {
    const names = cols.join(',');
    await db.query(
      'INSERT INTO kb.' +
        table +
        ' (' +
        names +
        ') SELECT ' +
        names +
        ' FROM json_populate_recordset(NULL::kb.' +
        table +
        ',$1::json)',
      [JSON.stringify(rows.slice(i, i + 400))]
    );
  }
}

export async function seedCopy(db, folder) {
  assert(/^cloud-[0-9TZ-]+$/.test(folder));
  const base = '.local-data/backups/' + folder + '/';
  const manifest = read(base + 'manifest.json');
  assert.equal(
    sha(manifest),
    JSON.parse(read(base + 'verified.json')).manifestSha256
  );
  await db.exec(schema.slice(0, start));
  const tables = JSON.parse(manifest).tables;
  for (const table of ['review_items', 'cleanup_files', 'cleanup_bindings']) {
    const name = 'kb.' + table,
      bytes = read(base + name + '.jsonl.gz');
    assert.equal(sha(bytes), tables.find((t) => t.name === name).hash);
    const rows = lines(bytes).filter((r) =>
      table === 'review_items'
        ? r.origin === 'cleanup_audit'
        : r.cleanup_version === 'isogeochem_cleanup_v1'
    );
    await insert(db, table, rows);
  }
}

async function snapshot(db) {
  const {
    rows: [row],
  } =
    await db.query(`SELECT (SELECT count(*)::int FROM kb.visible_chunks) visible,
 (SELECT count(*)::int FROM kb.review_items) reviews,
 (SELECT count(*)::int FROM kb.ingestion_jobs WHERE status IN ('queued','running')) busy,
 (SELECT status FROM kb.ingestion_jobs WHERE id=133) legacy,
 (SELECT enabled FROM kb.engines WHERE system_key='isogeochem') legacy_enabled,
 (SELECT max(version) FROM kb.schema_migrations) version`);
  return row;
}
export async function install(db, copy, data, model) {
  const exec = (sql) => (copy ? db.exec(sql) : db.query(sql));
  await exec('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    const before = await snapshot(db);
    assert.equal(before.busy, 0);
    assert([8, 9].includes(before.version));
    if (!copy) {
      assert.equal(before.legacy, 'paused');
      const {
        rows: [r],
      } = await db.query(
        `SELECT count(*)::int AS matched FROM kb.cleanup_files f
       JOIN kb.cloud_files c ON c.path=f.source_path AND c.reference='blob://'||f.clean_sha256
       WHERE f.active AND f.cleanup_version=$1`,
        [data.activeVersion]
      );
      assert.equal(r.matched, data.files.length);
    }
    await exec(sql);
    const prior = (
      await db.query('SELECT digest FROM kb.forum_releases WHERE digest=$1', [
        digest,
      ])
    ).rows;
    if (!prior.length) {
      await db.query(
        'INSERT INTO kb.forum_releases(digest,cleanup_version,allow_model) VALUES ($1,$2,$3)',
        [digest, data.activeVersion, model]
      );
      await insert(db, 'forum_posts', data.posts);
      await exec('ANALYZE kb.forum_posts');
      const {
        rows: [r],
      } = await db.query(
        'SELECT count(*)::int AS n FROM kb.eligible_forum_posts WHERE release=$1',
        [digest]
      );
      assert.equal(
        r.n,
        data.posts.length,
        'Source or review decisions changed. Reconcile before activation.'
      );
      await db.query(
        'UPDATE kb.forum_releases SET enabled=true WHERE digest=$1',
        [digest]
      );
    }
    const after = await snapshot(db);
    assert.deepEqual(after, { ...before, version: 9 });
    await exec('COMMIT');
    console.log('Verified', after);
  } catch (e) {
    await exec('ROLLBACK');
    throw e;
  }
}
async function main() {
  const [mode, arg] = process.argv.slice(2);
  assert(['--test', '--apply', '--check', '--schema'].includes(mode));
  const copy = mode === '--test';
  if (mode === '--apply') assert(['keyword', 'model'].includes(arg));
  const data = copy || mode === '--apply' ? selection() : null;
  const db = copy
    ? await PGlite.create({ extensions: { vector, pg_trgm } })
    : new Client({
        connectionString: parseEnv(read('.env.cloud.local').toString())
          .DATABASE_URL,
        connectionTimeoutMillis: 15000,
      });
  try {
    if (copy) await seedCopy(db, arg);
    else await db.connect();
    if (mode === '--schema') {
      await db.query('BEGIN');
      try {
        const before = await snapshot(db);
        assert([8, 9].includes(before.version));
        assert.equal(before.busy, 0);
        await db.query(sql);
        assert.deepEqual(await snapshot(db), { ...before, version: 9 });
        await db.query('COMMIT');
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      }
    }
    if (data) await install(db, copy, data, arg === 'model');
    console.log(
      (
        await db.query(`SELECT (SELECT count(*)::int FROM kb.visible_forum_posts) searchable,
   (SELECT count(*)::int FROM kb.forum_posts) staged,
   (SELECT allow_model FROM kb.forum_releases WHERE enabled) model,
   pg_size_pretty(pg_total_relation_size('kb.forum_posts')) storage`)
      ).rows
    );
  } finally {
    if (copy) await db.close();
    else await db.end();
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main().catch((e) => {
    console.error(e.code || e.name, String(e.message).slice(0, 180));
    process.exitCode = 1;
  });
