import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const src = path.join(root, 'frontend/src');
const embedding = [1, ...Array(1023).fill(0)];

function modules(db, repositoryRoot) {
  const cache = new Map();
  const model = {
    hasOpenAIKey: () => true,
    createEmbeddings: async (inputs) => inputs.map(() => embedding),
    planKnowledgeRetrieval: async () => ({
      correctedQuestion: '',
      keywordQuery: '',
    }),
    generateGroundedAnswer: async () => ({
      answer: 'Unverified [KB:987654321]',
      generationMs: 1,
    }),
    verifyGroundedAnswer: async () => {
      throw Error('Simulated unavailable verifier');
    },
  };
  function load(file) {
    if (cache.has(file)) return cache.get(file);
    const exported = {};
    cache.set(file, exported);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    }).outputText;
    function localRequire(name) {
      if (name === 'server-only') return {};
      if (name === '@/lib/cloud/knowledge-files')
        return { hydrateKnowledgePath: async () => {} };
      if (name === './openai') return model;
      if (name === './db' || name === '@/lib/knowledge/db')
        return {
          getKnowledgeDatabase: async () => db,
          asVectorLiteral: (v) => JSON.stringify(v),
        };
      if (name === './config' || name === '@/lib/knowledge/config')
        return {
          getKnowledgeConfig: () => ({
            repositoryRoot,
            embeddingDimensions: 1024,
            answerModel: 'fixture',
            embeddingModel: 'fixture',
          }),
          getWorkspaceEnvironmentValue: () => undefined,
          assertPathInsideRepository: (s) => s,
        };
      if (name === './document-parser')
        return {
          SUPPORTED_SOURCE_EXTENSIONS: new Set(['.txt']),
          parseKnowledgeDocument: async (p, data) => ({
            messages: get('parser').parseMergedConversation(data.toString()),
            parserVersion: 'test',
            sourceFormat: 'merged_conversation_text',
          }),
        };
      if (name.startsWith('@/'))
        return load(path.join(src, name.slice(2) + '.ts'));
      if (name.startsWith('.'))
        return load(path.resolve(path.dirname(file), name + '.ts'));
      return require(name);
    }
    new Function('exports', 'require', code)(exported, localRequire);
    return exported;
  }
  const get = (name) => load(path.join(src, 'lib/knowledge', name + '.ts'));
  return {
    get,
    model,
    route: (relative) =>
      load(path.join(src, 'app/api/knowledge', relative, 'route.ts')),
  };
}

async function setup(t) {
  const work = mkdtempSync(path.join(tmpdir(), 'p2l-test-'));
  const db = await PGlite.create({ extensions: { pg_trgm, vector } });
  t.after(async () => {
    await db.close();
    rmSync(work, { recursive: true, force: true });
  });
  const api = modules(db, work);
  const schema = api.get('schema').KNOWLEDGE_SCHEMA_SQL;
  await db.exec(schema);
  const first = async (sql, params = []) =>
    (await db.query(sql, params)).rows[0];
  const engine = Number((await first('SELECT id FROM kb.engines')).id);
  const ingest = api.get('ingestion');
  const name = 'register.txt';
  const file = path.resolve(work, name);
  const write = (body) =>
    writeFileSync(
      file,
      'Subject: isotope calibration\nAuthor: Test\nDate: 1 January 2025\n' +
        '='.repeat(50) +
        '\n' +
        body +
        '\n'
    );
  write(
    'Kiel isotope calibration standard voltage at 12 mV. Check reference gas pressure.'
  );
  const index = async (target = 320, mode = 'indexed') => {
    const options = {
      mode,
      sourcePath: file,
      embeddingModel: 'fixture',
      embeddingDimensions: 1024,
      chunkTargetTokens: target,
      chunkOverlapTokens: 50,
      engineId: engine,
      technicalReviewEnabled: false,
    };
    const { jobId } = await ingest.createIngestionJob(options);
    return ingest.processJobStep(jobId);
  };
  const result = await index();
  assert.ok(!result.failed, result.error);
  const row = await first('SELECT id,source_id,message_id FROM kb.chunks');
  assert.ok(row);
  return {
    ...api,
    work,
    index,
    write,
    db,
    schema,
    first,
    engine,
    chunk: Number(row.id),
    source: Number(row.source_id),
    message: Number(row.message_id),
  };
}

test('one policy covers text, vectors, manual engine selection, passages, downloads and review changes', async (t) => {
  const { db, engine, chunk, source, get, route, schema, first } =
    await setup(t);
  const { hybridRetrieve, getKnowledgePassage, answerKnowledgeQuestion } =
    get('retrieval');
  const read = async (mode = 'text', options = {}) =>
    (await hybridRetrieve('Kiel', 20, { mode, ...options })).map(
      (e) => e.chunkId
    );
  const content = () =>
    route('sources/[id]/content').GET(new Request('http://localhost/'), {
      params: Promise.resolve({ id: source }),
    });
  const visible = async (yes) => {
    for (const mode of ['text', 'semantic', 'hybrid'])
      assert.deepEqual(await read(mode), yes ? [chunk] : []);
    assert.equal(Boolean(await getKnowledgePassage(chunk)), yes);
    const response = await content();
    assert.equal(response.status, yes ? 200 : 404);
    await response.arrayBuffer();
  };
  await visible(true);
  const answer = await answerKnowledgeQuestion({
    question: 'Kiel',
    rerank: false,
  });
  assert.doesNotMatch(answer.answer, /987654321/);
  await db.exec(
    "INSERT INTO kb.engines(name,slug,enabled) VALUES('Off','off',false);INSERT INTO kb.engine_sources(engine_id,source_id) SELECT id," +
      source +
      " FROM kb.engines WHERE slug='off'"
  );
  const disabled = Number(
    (await first("SELECT id FROM kb.engines WHERE slug='off'")).id
  );
  assert.deepEqual(await read('text', { engineId: disabled }), []);
  assert.deepEqual(await read('semantic', { engineIds: [disabled] }), []);
  assert.deepEqual(await read('text', { engineIds: [] }), []);
  assert.deepEqual((await getKnowledgePassage(chunk)).engineNames.length, 1);
  await db.exec('UPDATE kb.engines SET enabled=false');
  await visible(false);
  await db.query('UPDATE kb.engines SET enabled=true WHERE id=$1', [engine]);
  await db.exec('UPDATE kb.engine_sources SET enabled=false');
  await visible(false);
  await db.query(
    'UPDATE kb.engine_sources SET enabled=true WHERE engine_id=$1',
    [engine]
  );
  for (const status of ['obsolete', 'processing', 'failed']) {
    await db.query('UPDATE kb.sources SET status=$1', [status]);
    await visible(false);
  }
  await db.exec("UPDATE kb.sources SET status='indexed'");
  await db.exec(`INSERT INTO kb.review_items(message_id,source_id,source_path,source_name,source_ordinal,stable_id,content_fingerprint)
 SELECT m.id,s.id,s.source_path,s.source_name,m.source_ordinal,m.stable_id,m.metadata->>'reviewFingerprint' FROM kb.messages m JOIN kb.sources s ON s.id=m.source_id`);
  for (const status of ['pending', 'quarantined', 'skipped', 'kept']) {
    await db.query('UPDATE kb.review_items SET status=$1', [status]);
    await visible(status === 'kept');
  }
  await db.exec(
    "UPDATE kb.review_items SET message_id=NULL,source_id=NULL,status='quarantined'"
  );
  await visible(false);
  await db.exec('DELETE FROM kb.engine_sources');
  await db.exec(schema);
  assert.equal(
    Number((await first('SELECT count(*) n FROM kb.engine_sources')).n),
    0
  );
});

test('failed swaps roll back, exact citations survive reindexing and different content never inherits the old link', async (t) => {
  const { db, chunk, get, first, index, write } = await setup(t);
  const passage = () => get('retrieval').getKnowledgePassage(chunk);
  await db.exec(
    'ALTER TABLE kb.chunks ADD CONSTRAINT simulated_failure CHECK(false) NOT VALID'
  );
  assert.ok((await index(400)).failed);
  assert.equal((await passage()).chunkId, chunk);
  await db.exec('ALTER TABLE kb.chunks DROP CONSTRAINT simulated_failure');
  assert.ok((await index(450, 'parse_only')).failed);
  assert.equal((await passage()).chunkId, chunk);
  const swapped = await index(450);
  assert.ok(!swapped.failed, swapped.error);
  assert.notEqual((await passage()).chunkId, chunk);
  write('An entirely different isotope measurement.');
  const changed = await index(500);
  assert.ok(!changed.failed, changed.error);
  assert.equal(await passage(), null);
  assert.equal(
    Number(
      (await first("SELECT count(*) n FROM kb.sources WHERE status='obsolete'"))
        .n
    ),
    1
  );
});

test('archive ingestion requires a manifest and exact reviewed fingerprints before model work', async (t) => {
  const { db, get, work } = await setup(t);
  const { archiveFiles, publicationPlan, reviewFingerprint } =
    get('publication');
  const folder = 'Raw ISOGEOCHEM data',
    name = folder + '/sample.txt';
  const digest = 'a'.repeat(64),
    raw = 'b'.repeat(64);
  const messages = [
    { sourceOrdinal: 0, subjectNormalized: 'Test', cleanText: 'Held' },
    { sourceOrdinal: 1, subjectNormalized: 'Test', cleanText: 'Eligible' },
  ];
  const fingerprint = reviewFingerprint('Test', 'Held');
  await assert.rejects(
    publicationPlan(db, name, digest, messages),
    /Unregistered/
  );
  await db.query(
    "INSERT INTO kb.cleanup_files VALUES($1,'v1',$2,$3,$2,$3,2,1,true)",
    [name, raw, digest]
  );
  await db.query(
    `INSERT INTO kb.review_items(source_path,source_name,source_ordinal,stable_id,content_fingerprint,status,origin)
 VALUES($1,'sample.txt',0,'old',$2,'quarantined','cleanup_audit')`,
    [name, fingerprint]
  );
  await db.query(
    "INSERT INTO kb.cleanup_bindings SELECT $1,'v1',7,0,'old',$2,id,false FROM kb.review_items",
    [name, fingerprint]
  );
  assert.deepEqual(await archiveFiles(db, work, path.join(work, folder)), [
    path.resolve(work, name),
  ]);
  await assert.rejects(
    archiveFiles(db, work, path.resolve(work, folder, 'nested', 'sample.txt'))
  );
  await assert.rejects(publicationPlan(db, 'alias.txt', raw, messages));
  await assert.rejects(publicationPlan(db, name, raw, messages));
  await assert.rejects(
    publicationPlan(db, name, digest, [
      { ...messages[0], cleanText: 'Changed' },
      messages[1],
    ]),
    /fingerprint/
  );
  for (const status of ['quarantined', 'pending', 'skipped', 'kept']) {
    await db.query('UPDATE kb.review_items SET status=$1', [status]);
    const plan = await publicationPlan(db, name, digest, messages);
    assert.equal(plan.messages.length, status === 'kept' ? 2 : 1);
  }
  await db.exec('UPDATE kb.cleanup_bindings SET requires_review=true');
  assert.equal(
    (await publicationPlan(db, name, digest, messages)).messages.length,
    1
  );
});

test('only equation coefficients bypass PDF phone masking', () => {
  const { maskPersonalData, maskPdfPersonalData } = modules(null, '').get(
    'parser'
  );
  const math =
    'α = 1.00921 4.11,\nδ18Ol = (1.00921)(1000 + δ18Ov) − 1000\nK = 0.00037591\n0.001234567\t=';
  assert.equal(maskPdfPersonalData(math), math);
  assert.match(maskPersonalData(math), /phone redacted/);
  for (const input of [
    'Tel = 1.12345678',
    'Fax = 32.12345678',
    'Contact: +55 (11) 99999-0255',
    'K = 123-456-7890',
    '1.12345678',
    'phone +1 425 555 0100',
  ]) {
    assert.match(maskPdfPersonalData(input), /phone redacted/);
  }
  assert.equal(
    maskPdfPersonalData('K = 0.00235671\nuser@example.org'),
    'K = 0.00235671\n[email redacted]'
  );
});

test('BM25 uses visible corpus statistics, handles exact tokens and updates atomically', async (t) => {
  const { db, get, model, first, write, index, engine, chunk } = await setup(t);
  model.hasOpenAIKey = () => false;
  const rank = async (q, engineId = engine) =>
    (await get('retrieval').hybridRetrieve(q, 10, { engineId })).map(
      (x) => x.chunkId
    );
  assert.deepEqual(await rank('pressure'), [chunk]);
  assert.deepEqual(await rank('notarealwordxyz'), []);
  assert.equal(
    Number((await first('SELECT count(*) n FROM kb.bm25_documents')).n),
    1
  );
  await db.query(
    "UPDATE kb.chunks SET content='Sensitivity at δ13C with 1009450 and KF-21' WHERE id=$1",
    [chunk]
  );
  assert.deepEqual(await rank('1009450'), [chunk]);
  assert.deepEqual(await rank('d13c'), [chunk]);
  assert.deepEqual(await rank('pressure'), []);
  await db.exec('UPDATE kb.engines SET enabled=false');
  assert.deepEqual(await rank('1009450'), []);
  await db.exec('UPDATE kb.engines SET enabled=true');
  write('New calibration test in replacement.');
  model.hasOpenAIKey = () => true;
  const r = await index(600);
  assert(!r.failed, r.error);
  model.hasOpenAIKey = () => false;
  assert.deepEqual(await rank('1009450'), []);
  assert.equal((await rank('replacement')).length, 1);
  await db.exec('DELETE FROM kb.chunks');
  assert.equal(
    Number((await first('SELECT count(*) n FROM kb.bm25_documents')).n),
    0
  );
});

test('verification requires direct support, the cited excerpt and an available verifier', async (t) => {
  const { get, model, chunk } = await setup(t);
  const ask = () =>
    get('retrieval').answerKnowledgeQuestion({
      question: 'Kiel',
      rerank: false,
    });
  const answer = 'The standard is 12 mV [KB:' + chunk + '].';
  model.generateGroundedAnswer = async () => ({ answer, generationMs: 1 });
  const good = {
    supported: true,
    answersQuestion: true,
    verifiedAnswer: answer,
    unsupportedClaims: [],
    support: [{ chunkId: chunk, quote: 'standard voltage at 12 mV' }],
    rationale: 'Supported.',
    verificationMs: 1,
  };
  const unavailable = await ask();
  assert(unavailable.meta.abstained);
  assert.equal(unavailable.meta.verificationSupported, false);
  for (const change of [
    { supported: false },
    { answersQuestion: false },
    { unsupportedClaims: ['bad claim'] },
    { support: [] },
    { support: [{ chunkId: chunk, quote: 'standard voltage at 99 mV' }] },
    { verifiedAnswer: answer + ' [KB:98765432]' },
    { verifiedAnswer: 'No citation' },
    { verifiedAnswer: answer + ' [KB:bad]' },
  ]) {
    model.verifyGroundedAnswer = async () => ({ ...good, ...change });
    const response = await ask();
    assert(response.meta.abstained);
    assert.equal(response.meta.citationCount, 0);
  }
  model.verifyGroundedAnswer = async () => good;
  const checked = await ask();
  assert.equal(checked.answer, answer);
  assert.equal(checked.meta.citationCount, 1);
});

test('a completed batch survives a database reopen and a stale claimant cannot replace its successor', async (t) => {
  const work = mkdtempSync(path.join(tmpdir(), 'p2l-restart-'));
  const open = () =>
    PGlite.create(path.join(work, 'db'), { extensions: { pg_trgm, vector } });
  let db = await open();
  t.after(async () => {
    await db.close();
    rmSync(work, { recursive: true, force: true });
  });
  let api = modules(db, work);
  await db.exec(api.get('schema').KNOWLEDGE_SCHEMA_SQL);
  const file = path.join(work, 'restart.txt');
  const engine = Number(
    (await db.query('SELECT id FROM kb.engines LIMIT 1')).rows[0].id
  );
  const ingest = () => api.get('ingestion');
  const create = async (seq) => {
    writeFileSync(
      file,
      Array.from(
        { length: 68 },
        (_, i) =>
          'Subject: calibration ' +
          i +
          '\nAuthor: Test\nDate: 1 January 2025\n' +
          '='.repeat(50) +
          '\nCalibration gas signal ' +
          i +
          ' run ' +
          seq +
          ' for isotope test.\n' +
          '='.repeat(50) +
          '\n'
      ).join('\n')
    );
    const { jobId } = await ingest().createIngestionJob({
      sourcePath: file,
      engineId: engine,
      mode: 'indexed',
      technicalReviewEnabled: false,
      chunkTargetTokens: 600,
      chunkOverlapTokens: 90,
      embeddingModel: 'fixture',
      embeddingDimensions: 1024,
    });
    return jobId;
  };
  const batches = async () =>
    Number(
      (await db.query('SELECT count(*) n FROM kb.embedding_batches')).rows[0].n
    );
  const expire = async (id) => {
    await db.query(
      "UPDATE kb.ingestion_jobs SET heartbeat_at=now()-interval '50 minutes' WHERE id=$1",
      [id]
    );
    await ingest().controlIngestionJob(id, 'resume');
  };
  for (const seq of [1, 2]) {
    const id = await create(seq);
    const calls = [];
    let entered, release;
    const pending = new Promise((resolve) => {
      entered = resolve;
    });
    const suspended = new Promise((resolve) => {
      release = resolve;
    });
    const mock = async (inputs) => {
      if (calls.length === 1) {
        entered();
        await suspended;
      }
      calls.push(inputs.length);
      return inputs.map(() => embedding);
    };
    api.model.createEmbeddings = mock;
    const first = ingest().processJobStep(id);
    await Promise.race([
      pending,
      first.then((result) => assert.fail(result.error || 'No second batch')),
    ]);
    assert.equal(await batches(), 1);
    assert((await ingest().processJobStep(id)).busy);
    if (seq === 1) {
      // The first worker never returns. Close and reopen the on-disk store.
      await db.close();
      db = await open();
      api = modules(db, work);
    }
    api.model.createEmbeddings = async (inputs) => {
      calls.push(inputs.length);
      return inputs.map(() => embedding);
    };
    await expire(id);
    const retry = await ingest().processJobStep(id);
    assert.ok(!retry.failed, retry.error);
    assert.deepEqual(calls, [32, 32, 4]);
    assert.equal(await batches(), 0);
    if (seq === 2) {
      release();
      assert((await first).busy);
    }
    assert.equal(
      (await db.query('SELECT status FROM kb.job_files WHERE job_id=$1', [id]))
        .rows[0].status,
      'completed'
    );
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM kb.visible_chunks')).rows[0]
        .n,
      68
    );
  }
});
