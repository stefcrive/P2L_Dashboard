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
test('ranks a version phrase above scattered terms without relaxing quoted filters', async (t) => {
  const db = await fixture(t);
  await db.exec(`
    UPDATE kb.forum_posts SET body='Windows software, 7 errors installing Isodat.' WHERE locator='T1-0';
    UPDATE kb.forum_posts SET body='Isodat installed on Windows 7 with SP 0.64.' WHERE locator='T1-1';`);
  const hits = await api.findPosts(db, 'Windows 7 "Isodat"');
  assert.deepEqual(
    hits.map((p) => p.locator),
    ['T1-1', 'T1-0']
  );
  const pack = await api.findPosts(db, 'service pack');
  assert.deepEqual(
    pack.map((p) => p.locator),
    ['T1-1']
  );
  await db.exec(
    "UPDATE kb.forum_posts SET subject='GasBench/Delta V' WHERE locator='T1-4'"
  );
  assert.equal(
    (await api.findPosts(db, 'GasBench Delta V'))[0].locator,
    'T1-4'
  );
  assert.equal(
    (await api.findPosts(db, 'GasBench Delta V "missing column"')).length,
    0
  );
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
test('explicit research follows a delayed solution while the message view stays local in time', async (t) => {
  const db = await fixture(t);
  await db.exec(`
    UPDATE kb.forum_posts SET subject='Intermittent drift on collector' WHERE thread_key='A';
    UPDATE kb.forum_posts SET posted_at='2020-02-24' WHERE locator='T1-4';
    UPDATE kb.forum_posts SET posted_at='2020-05-01' WHERE locator='T1-2';
  `);
  const opened = await api.openForumPost(db, 'T1-0');
  assert.deepEqual(
    opened.thread.map((p) => p.locator),
    ['T1-1']
  );
  const run = () =>
    api.researchForum(db, 'oscillation', true, async (q, queries, passages) => {
      const found = passages.some((x) => x.locator === 'T1-4');
      return {
        queries: [],
        threads: ['T1-0'],
        relevant: found ? ['T1-4'] : [],
        sufficient: found,
      };
    });
  const r = await run();
  assert.equal(r.hits[0].locator, 'T1-4');
  assert(!r.hits.some((x) => x.locator === 'T1-2'));
  await db.exec("UPDATE kb.review_items SET status='pending'");
  assert(!(await run()).hits.some((x) => x.locator === 'T1-4'));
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

const answers = {};
Function(
  'exports',
  ts.transpileModule(read('forum-answer'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText
)(answers);

const sample = {
  locator: 'T3-7',
  subject: 'Drift',
  posted_at: '2020-01-02',
  start: 41,
  excerpt:
    'Contact abc@example.org\nSignal moved by\n  -1.25 V after adjustment. The unit was replaced.',
};
const claim = {
  kind: 'observation',
  text: 'The signal moved by -1.25 V after adjustment.',
  citations: [
    { locator: 'T3-7', quote: 'Signal moved by -1.25 V after adjustment.' },
  ],
};
const ok = {
  index: 0,
  supported: true,
  attributionCorrect: true,
  measurementsCorrect: true,
};
const pass = {
  answersQuestion: true,
  matchesRequestedContext: true,
  addressesConflicts: true,
  checks: [ok],
};
const screen = (s) => s.replace(/abc@example\.org/g, '[email redacted]');
async function answer(draft, check = pass, posts = [sample]) {
  const sent = [];
  let allowed = 0;
  const run = answers.createForumAnswerer(screen, async (req) => {
    assert.equal(allowed, sent.length + 1);
    assert(!req.input.includes('abc@example.org'));
    sent.push(req.name);
    if (req.name === 'forum_answer') return draft;
    if (check instanceof Error) throw check;
    return check;
  });
  const result = await run(
    'What happened? abc@example.org',
    posts,
    async () => {
      allowed++;
    }
  );
  return { result, sent };
}
test('cited answer checks separately and highlights the exact original span, including line breaks', async () => {
  const { result, sent } = await answer(
    { claims: [claim] },
    { ...pass, extraText: 'unchecked prose' }
  );
  assert.deepEqual(sent, ['forum_answer', 'forum_audit']);
  assert.equal(result.status, 'checked');
  const c = result.claims[0].citations[0];
  assert.equal(c.locator, sample.locator);
  assert.equal(c.date, sample.posted_at);
  assert.equal(c.quote, 'Signal moved by\n  -1.25 V after adjustment.');
  assert.equal(sample.excerpt.slice(c.start - 41, c.end - 41), c.quote);
  assert(!JSON.stringify(result).includes('unchecked prose'));
});
test('rejects invented sources, masked material, changed signs, unsupported values and ambiguous quotations before audit', async () => {
  const citations = claim.citations[0];
  for (const bad of [
    { ...claim, citations: [] },
    { ...claim, kind: 'verified_fact' },
    { ...claim, text: 'The signal moved by 1.25 V.' },
    { ...claim, text: 'The signal moved by -1.250 V.' },
    { ...claim, text: 'Visit https://example.org' },
    { ...claim, citations: [{ ...citations, locator: 'T7-3' }] },
    {
      ...claim,
      citations: [
        { ...citations, quote: 'Signal moved by -1.25 V after replacement.' },
      ],
    },
    {
      ...claim,
      text: 'Contact',
      citations: [{ ...citations, quote: 'Contact abc@example.org' }],
    },
    {
      ...claim,
      text: 'positive 1.25 V',
      citations: [{ ...citations, quote: '1.25 V after adjustment.' }],
    },
  ]) {
    const { result, sent } = await answer({ claims: [bad] });
    assert.deepEqual(result, { status: 'unsupported' });
    assert.deepEqual(sent, ['forum_answer']);
  }
  assert.deepEqual(
    (
      await answer({ claims: [claim] }, pass, [
        { ...sample, excerpt: sample.excerpt.repeat(2) },
      ])
    ).result,
    { status: 'unsupported' }
  );
});
test('incomplete checks, overlooked conflicts, unproven outcomes and service failures never publish a draft', async () => {
  for (const bad of [
    { ...pass, answersQuestion: false },
    { ...pass, matchesRequestedContext: false },
    { ...pass, matchesRequestedContext: undefined },
    { ...pass, addressesConflicts: false },
    { ...pass, checks: [] },
    { ...pass, checks: [{ ...ok, index: 1 }] },
    { ...pass, checks: [{ ...ok, supported: false }] },
    { ...pass, checks: [{ ...ok, attributionCorrect: false }] },
    { ...pass, checks: [{ ...ok, measurementsCorrect: false }] },
    null,
  ]) {
    assert.deepEqual((await answer({ claims: [claim] }, bad)).result, {
      status: 'unsupported',
    });
  }
  assert.deepEqual(
    (await answer({ claims: [claim, claim] }, { ...pass, checks: [ok, ok] }))
      .result,
    { status: 'unsupported' }
  );
  assert.deepEqual(
    (await answer({ claims: [claim] }, new Error('offline'))).result,
    { status: 'unavailable' }
  );
  assert.deepEqual(await answer({ claims: [] }), {
    sent: ['forum_answer'],
    result: { status: 'insufficient' },
  });
  assert.deepEqual(await answer(null, pass, []), {
    sent: [],
    result: { status: 'insufficient' },
  });
});
test('citation workflow preserves opposing reports with separate sources', async () => {
  const competing = {
    ...sample,
    locator: 'T6-3',
    excerpt: 'In our case we saw no change.',
  };
  const conflict = {
    kind: 'conflict',
    text: 'One signal moved by -1.25 V while another remained unchanged.',
    citations: [
      ...claim.citations,
      { locator: 'T6-3', quote: competing.excerpt },
    ],
  };
  const { result } = await answer({ claims: [conflict] }, pass, [
    sample,
    competing,
  ]);
  assert.equal(result.status, 'checked');
  assert.deepEqual(
    result.claims[0].citations.map((c) => c.locator),
    ['T3-7', 'T6-3']
  );
});
test('rechecks eligibility before sending evidence and after the last model call, preserving ordinary retrieval', async (t) => {
  const db = await fixture(t);
  const plan = async () => ({
    sufficient: true,
    relevant: ['T1-4'],
    threads: [],
    queries: [],
  });
  const draft = {
    claims: [
      {
        kind: 'observation',
        text: 'A switchboard reset was reported.',
        citations: [{ locator: 'T1-4', quote: 'Switchboard reset.' }],
      },
    ],
  };
  const make = (hook) =>
    answers.createForumAnswerer(screen, async (r) => {
      await hook(r.name);
      return r.name === 'forum_answer' ? draft : pass;
    });
  const request = (fn) =>
    api.researchForum(db, 'switchboard', true, plan, make(fn));
  assert.equal((await request(() => {})).answer.status, 'checked');
  assert.equal(
    (await api.researchForum(db, 'switchboard', true, plan)).answer,
    undefined
  );
  assert.equal(
    (await api.researchForum(db, 'switchboard', false)).answer,
    undefined
  );
  const unavailable = await api.researchForum(
    db,
    'switchboard',
    true,
    async () => {
      throw Error('planner down');
    },
    make(() => assert.fail())
  );
  assert.equal(unavailable.answer.status, 'unavailable');
  assert(unavailable.hits.length);
  for (const stage of ['forum_answer', 'forum_audit']) {
    const sent = [];
    await assert.rejects(
      request(async (name) => {
        sent.push(name);
        if (name === stage)
          await db.exec("UPDATE kb.review_items SET status='quarantined'");
      }),
      /Archive changed/
    );
    assert.equal(sent.length, stage === 'forum_answer' ? 1 : 2);
    await db.exec("UPDATE kb.review_items SET status='kept'");
  }
  await assert.rejects(
    request(async (name) => {
      if (name === 'forum_answer')
        await db.exec('UPDATE kb.forum_releases SET allow_model=false');
    }),
    /Archive changed/
  );
});

const longPost = (body) => ({
  ...sample,
  body,
  thread_key: 'test',
  fingerprint: s,
  release: d,
});
test('long excerpts find late evidence beyond repeated terms and preserve exact UTF-16 offsets', () => {
  const body =
    '🔬 İ ' +
    'valve valve valve heater\n'.repeat(100) +
    'At the last valve the heater showed δ13C drift of −1.25‰.\n';
  const p = api.excerpt(
    longPost(body),
    api.keywords('valve heater δ13C drift')
  );
  assert(p.start > 850);
  assert.equal(p.excerpt, body.slice(p.start, p.end));
  assert(p.excerpt.includes('δ13C drift of −1.25‰'));
  assert.equal(p.end, body.length);
  assert(p.excerpt.length <= 850);
});

test('a reply outranks a quoted question, but a specific detail in the quote remains searchable', () => {
  const body =
    'Check the pinch valve. A damaged seat might explain acid leakage.\n' +
    'On Friday, a user wrote:\n' +
    'How does a pinch valve on the acid line work?\n'.repeat(45) +
    'The tubing hardness specification is 40 units for the spare piston.';
  const read = (q) => api.excerpt(longPost(body), api.keywords(q), q);
  assert(
    read(
      'Which pinch valve part might explain acid leakage on the line?'
    ).excerpt.includes('damaged seat')
  );
  assert(
    read(
      'What tubing hardness specification for the spare piston?'
    ).excerpt.includes('40 units')
  );
});

test('the planner and answerer see distinct symptom and outcome sections within the ten-excerpt budget', async () => {
  const symptom =
    'The rotary pump started gurgling after the turbo was repaired.';
  const outcome = 'The turbo finally worked with a new seal.';
  const body = symptom + '\n' + 'More discussion.\n'.repeat(160) + outcome;
  const posts = Array.from({ length: 12 }, (_, i) => ({
    ...longPost(i ? 'Unrelated short report ' + i : body),
    thread_key: 'key' + i,
    locator: 'T3-' + i,
  }));
  const db = { query: async () => ({ rows: posts }) };
  function verify(passages) {
    assert.equal(passages.length, 10);
    const same = passages.filter((p) => p.locator === 'T3-0');
    assert.equal(same.length, 2);
    assert(same[0].excerpt.includes(outcome));
    assert(same[1].excerpt.includes(symptom));
    assert(same[1].end <= same[0].start);
    for (const p of same) assert.equal(p.excerpt, body.slice(p.start, p.end));
  }
  const result = await api.researchForum(
    db,
    'What finally worked for the gurgling rotary pump after turbo repair?',
    true,
    async (q, queries, passages) => {
      verify(passages);
      return { relevant: ['T3-0'], threads: [], queries: [], sufficient: true };
    },
    async (q, passages, check) => {
      await check();
      verify(passages);
      return { status: 'insufficient' };
    }
  );
  assert(!result.fallback);
  assert.equal(result.hits.filter((p) => p.locator === 'T3-0').length, 1);
});

test('a follow-up query can reveal a different section of the same message without adding rows', async () => {
  const body =
    'Question about drift. ' +
    'Some context. '.repeat(180) +
    'A calibration resistor needed replacement.';
  const db = { query: async () => ({ rows: [longPost(body)] }) };
  let rounds = 0;
  const r = await api.researchForum(
    db,
    'drift',
    true,
    async (q, queries, passages) => {
      rounds++;
      if (rounds === 1) {
        assert(!passages[0].excerpt.includes('resistor'));
        return {
          relevant: [],
          threads: [],
          queries: ['calibration resistor'],
          sufficient: false,
        };
      }
      assert(passages[0].excerpt.includes('resistor'));
      return {
        relevant: [sample.locator],
        threads: [],
        queries: [],
        sufficient: true,
      };
    }
  );
  assert.equal(rounds, 2);
  assert.equal(r.trace[1].added, 0);
  assert.equal(r.reason, 'Evidence located');
  assert(r.hits[0].excerpt.includes('replacement'));
});

test('citations resolve to the right section and reject duplicate or stitched quotes across sections', async () => {
  const common = 'Recurring alarm.';
  const first = { ...sample, start: 0, excerpt: common + ' Fault observed.' };
  const second = {
    ...sample,
    start: 1800,
    excerpt: common + '\nSignal moved by\n  -1.25 V after adjustment.',
  };
  const run = (quote) =>
    answer(
      {
        claims: [
          {
            ...claim,
            text: 'Instrument observation.',
            citations: [{ locator: sample.locator, quote }],
          },
        ],
      },
      pass,
      [first, second]
    );
  const { result } = await run('Signal moved by -1.25 V after adjustment.');
  assert.equal(result.status, 'checked');
  const c = result.claims[0].citations[0];
  assert.equal(c.start, second.start + common.length + 1);
  assert.equal(c.quote, second.excerpt.slice(c.start - second.start));
  for (const text of [common, 'Fault observed. Recurring alarm.']) {
    assert.equal((await run(text)).result.status, 'unsupported');
  }
});
