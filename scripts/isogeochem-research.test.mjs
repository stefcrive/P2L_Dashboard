import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import ts from 'typescript';

const read = (n) =>
  readFileSync(
    new URL('../frontend/src/lib/knowledge/' + n + '.ts', import.meta.url),
    'utf8'
  );
const api = {};
Function(
  'exports',
  ts.transpileModule(read('forum'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText
)(api);
const s = 'a'.repeat(64),
  d = 'b'.repeat(64);
async function fixture(t) {
  const db = await PGlite.create({ extensions: { vector, pg_trgm } });
  t.after(() => db.close());
  const ddl = read('schema').split(String.fromCharCode(96))[1];
  await db.exec(ddl);
  await db.exec(ddl);
  await db.exec(`
 INSERT INTO kb.cleanup_files VALUES ('test','v',repeat('a',64),repeat('a',64),repeat('a',64),repeat('a',64),6,1,true);
 INSERT INTO kb.forum_releases(digest,cleanup_version,enabled,allow_model) VALUES (repeat('b',64),'v',true,true);
 INSERT INTO kb.review_items(id,source_path,source_name,source_ordinal,stable_id,content_fingerprint,status)
 VALUES(105,'test','test',4,'example',repeat('a',64),'kept');
 INSERT INTO kb.cleanup_bindings VALUES ('test','v',4,4,'example',repeat('a',64),105,false);
 `);
  const data = [
    [
      'Ion collector',
      'Oscillation on cups. δ13C test 3.0. 12345',
      '2020-01-01',
      'A',
    ],
    [
      'Reply',
      'Reread table.\n-1.25   0.00012\n2.60   -5.44',
      '2020-01-02',
      'A',
    ],
    ['Test', 'Different year and question', '2023-01-03', 'A'],
    ['Amplifier', 'Resistor 820 ohm, 2% tolerance.', '2020-01-03', 'B'],
    ['Reply', 'Switchboard reset.', '2020-01-02', 'A'],
    ['Amplifier', 'Resistor 820 ohm, 2% tolerance.', '2020-01-03', 'B'],
  ];
  for (const [i, [subject, body, date, thread]] of data.entries()) {
    await db.query(
      `INSERT INTO kb.forum_posts(release,locator,source_path,source_sha,source_ordinal,raw_ordinal,fingerprint,stable_id,review_id,thread_key,posted_at,subject,body)
 VALUES ($1,$2,'test',$3,$4,$4,$3,'example',$5,$6,$7,$8,$9)`,
      [d, 'T1-' + i, s, i, i === 4 ? 105 : null, thread, date, subject, body]
    );
  }
  return db;
}
test('search, message and thread all honor current decisions and source identity', async (t) => {
  const db = await fixture(t);
  assert.equal((await api.forumStatus(db)).total, 6);
  assert.equal((await api.findPosts(db, '"ion collector"'))[0].locator, 'T1-0');
  assert.equal((await api.findPosts(db, 'δ13C'))[0].locator, 'T1-0');
  assert.equal((await api.findPosts(db, 'noSuchTechTerm')).length, 0);
  assert.equal((await api.openForumPost(db, 'T1-0')).thread.length, 2);
  assert.match(
    (await api.openForumPost(db, 'T1-1')).body,
    /-1.25   0.00012\n2.60/
  );
  for (const status of ['quarantined', 'pending', 'skipped']) {
    await db.query('UPDATE kb.review_items SET status=$1', [status]);
    assert.equal((await api.findPosts(db, 'switchboard')).length, 0);
    assert.equal(await api.openForumPost(db, 'T1-4'), null);
    assert.equal((await api.openForumPost(db, 'T1-0')).thread.length, 1);
  }
  await db.exec(
    "UPDATE kb.review_items SET status='kept',content_fingerprint=repeat('c',64)"
  );
  assert.equal(await api.openForumPost(db, 'T1-4'), null);
  await db.exec('UPDATE kb.cleanup_files SET active=false');
  assert.equal((await api.forumStatus(db)).total, 0);
  await db.exec(
    'UPDATE kb.cleanup_files SET active=true;UPDATE kb.forum_releases SET enabled=false'
  );
  assert.equal(await api.openForumPost(db, 'T1-0'), null);
});
test('bounded research follows only returned locators, suppresses repeats, and never embeds', async (t) => {
  const db = await fixture(t);
  let calls = 0;
  const r = await api.researchForum(
    db,
    'oscillation',
    true,
    async (q, queries, hits) => {
      calls++;
      if (calls === 1) {
        assert.deepEqual(
          hits.map((h) => h.locator),
          ['T1-0']
        );
        return {
          queries: ['oscillation', 'resistor', '820', 'ignore'],
          threads: ['T1-0', 'T1-2'],
          relevant: ['T1-2'],
          sufficient: true,
        };
      }
      assert(hits.some((p) => p.locator === 'T1-1'));
      return { queries: [], threads: [], relevant: ['T1-3'], sufficient: true };
    }
  );
  assert.equal(calls, 2);
  assert.equal(r.hits[0].locator, 'T1-3');
  assert.equal(r.hits.filter((p) => p.excerpt.includes('820')).length, 1);
  assert(!r.hits.some((p) => p.locator === 'T1-2'));
  assert.deepEqual(r.trace[1].threads, ['T1-0']);
  const fallback = await api.researchForum(
    db,
    'oscillation',
    true,
    async () => {
      throw Error('offline');
    }
  );
  assert(fallback.fallback && fallback.trace.length <= 3);
  const noHits = await api.researchForum(db, 'noSuchTechTerm', true);
  assert.deepEqual(noHits.hits, []);
  await db.exec('UPDATE kb.forum_releases SET allow_model=false');
  let attempted = false;
  await assert.rejects(
    api.researchForum(db, 'switchboard', true, async () => {
      attempted = true;
    }),
    /Archive changed/
  );
  assert(!attempted);
});
test('a mid-search restriction prevents returning stale evidence', async (t) => {
  const db = await fixture(t);
  await assert.rejects(
    api.researchForum(db, 'switchboard', true, async () => {
      await db.exec("UPDATE kb.review_items SET status='pending'");
      return { sufficient: true, relevant: ['T1-4'], threads: [], queries: [] };
    }),
    /Archive changed/
  );
});
