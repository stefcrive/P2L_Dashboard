import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { PGlite, types } from '@electric-sql/pglite';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const src = path.join(root, 'frontend/src');
const sql = readFileSync(
  path.join(root, 'supabase/migrations/20261215210000_atomic_lab_writes.sql'),
  'utf8'
);

async function setup(t) {
  const db = await PGlite.create({
    parsers: {
      [types.NUMERIC]: Number,
      [types.INT8]: Number,
      [types.TIMESTAMPTZ]: String,
    },
  });
  t.after(() => db.close());
  const cache = new Map();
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
    const localRequire = (name) => {
      if (name === 'server-only' || name === '@/lib/cloud/files') return {};
      if (name === '@/lib/cloud/database') return { cloudEnabled: () => false };
      if (name === '@/lib/local-db/db' || name === './db')
        return { getLocalAppDatabase: async () => db };
      if (name === '@/lib/supabase/admin')
        return {
          getApplicationDatabaseSource: () => 'local',
          getSupabaseAdminClient: () =>
            get('lib/local-db/supabase-adapter').getLocalSupabaseClient(),
        };
      if (name.startsWith('@/')) return get(name.slice(2));
      if (name.startsWith('.'))
        return load(path.resolve(path.dirname(file), name + '.ts'));
      return require(name);
    };
    new Function('exports', 'require', code)(exported, localRequire);
    return exported;
  }
  const get = (name) => load(path.join(src, name + '.ts'));
  await db.exec(get('lib/local-db/schema').LOCAL_APP_SCHEMA_SQL);
  await db.exec(sql);
  await db.exec(sql);
  const first = async (statement, params = []) =>
    (await db.query(statement, params)).rows[0];
  return { db, get, first };
}
const request = (data) =>
  new Request('http://localhost/api/test', {
    method: 'POST',
    body: JSON.stringify(data),
  });

test('real inventory entry points serialize deltas, reject stale edits, roll back history failures and deduplicate retries', async (t) => {
  const { db, get, first } = await setup(t);
  const form = {
    name: 'Test',
    materialType: 'consumable',
    availabilityStatus: 'available',
    currentStock: 5,
  };
  const create = get('app/api/materials/route').POST;
  const edit = get('app/api/materials/[id]/route').PATCH;
  const change = get('app/api/materials/stock/route').POST;
  const created = await (await create(request(form))).json();
  assert.ok(created.material, created.error);
  const id = created.material.id;
  const submit = (changes = {}) =>
    change(
      request({ materialId: id, action: 'restock', amount: 1, ...changes })
    );
  const state = () =>
    first(
      'SELECT current_stock AS stock,(SELECT count(*) FROM material_stock_movements) moves FROM materials_inventory WHERE id=$1',
      [id]
    );
  const updated = await first('SELECT p2l_save_material($1::jsonb) AS item', [
    JSON.stringify({ id, values: { supplier_reference: 'kept' } }),
  ]);
  assert.equal(updated.item.current_stock, 5);
  assert.equal(updated.item.supplier_reference, 'kept');
  const responses = await Promise.all([submit(), submit()]);
  assert.deepEqual(
    responses.map((r) => r.status),
    [200, 200]
  );
  assert.deepEqual(await state(), { stock: 7, moves: 3 });
  const key = crypto.randomUUID();
  for (let i = 0; i < 2; i++)
    assert.equal((await submit({ requestId: key })).status, 200);
  assert.equal((await submit({ requestId: key, amount: 2 })).status, 409);
  assert.deepEqual(await state(), { stock: 8, moves: 4 });
  const simultaneous = await Promise.all([
    submit({ action: 'consume' }),
    submit({ action: 'restock' }),
  ]);
  assert.ok(simultaneous.every((response) => response.ok));
  assert.deepEqual(await state(), { stock: 8, moves: 6 });
  assert.equal(
    (
      await edit(request({ ...form, expectedStock: 5 }), {
        params: Promise.resolve({ id }),
      })
    ).status,
    409
  );
  assert.equal((await submit({ action: 'consume', amount: 10 })).status, 200);
  assert.equal(
    (
      await first(
        "SELECT amount FROM material_stock_movements WHERE movement_type='consume' ORDER BY amount LIMIT 1"
      )
    ).amount,
    -8
  );
  await db.exec(
    'ALTER TABLE material_stock_movements ADD CONSTRAINT simulate_failure CHECK(false) NOT VALID'
  );
  assert.equal((await submit()).status, 500);
  assert.equal(
    (await edit(request(form), { params: Promise.resolve({ id }) })).status,
    500
  );
  assert.equal(
    (await create(request({ ...form, name: 'Different' }))).status,
    500
  );
  assert.deepEqual(await state(), { stock: 0, moves: 7 });
  assert.equal(
    (await first('SELECT count(*) n FROM materials_inventory')).n,
    1
  );
});
test('invalid or partial workbook replacement preserves the old document, rows, client and import status', async (t) => {
  const { db, get, first } = await setup(t);
  const { importResultFile } = get('lib/results/importer');
  const measurements = Array.from({ length: 567 }, (_, i) => ({
    identifier1: 'A',
    identifier2: 'B' + i,
    species: 'X',
    sourceSheet: '1',
    sourceRow: i + 1,
  }));
  const input = {
    client: { name: 'Fixture' },
    metadata: {
      fileName: 'test.xlsx',
      resultYear: 2026,
      analysisSeries: 'test',
    },
    relativePath: 'Results/test.xlsx',
    absolutePath: 'test.xlsx',
    storageOrigin: 'folder',
    bytes: new Uint8Array([1, 2, 3]),
    parsed: {
      measurements,
      identifier1Count: 1,
      speciesCount: 1,
      warnings: [],
    },
  };
  const imported = await importResultFile(input);
  const state = () =>
    first(
      'SELECT (SELECT count(*) FROM result_measurements) n,(SELECT count(*) FROM p2l_complete_imports) valid,(SELECT count(*) FROM clients) clients,content_sha256 digest FROM client_documents'
    );
  const expected = {
    n: 567,
    valid: 1,
    clients: 1,
    digest: imported.contentSha256,
  };
  assert.deepEqual(await state(), expected);
  await assert.rejects(
    importResultFile({
      ...input,
      assistantUploadId: crypto.randomUUID(),
      bytes: new Uint8Array([5]),
    }),
    /expired/
  );
  assert.deepEqual(await state(), expected);
  await assert.rejects(
    importResultFile({
      ...input,
      client: { name: 'Other' },
      bytes: new Uint8Array([4]),
      parsed: {
        ...input.parsed,
        measurements: [...measurements, measurements[0]],
      },
    }),
    /duplicate key/i
  );
  assert.deepEqual(await state(), expected);
  await assert.rejects(
    importResultFile({
      ...input,
      parsed: { ...input.parsed, measurements: [] },
    }),
    /No measurements/
  );
  await db.exec('DELETE FROM result_measurements WHERE source_row=567');
  assert.equal((await state()).valid, 0);
  assert.equal(
    (await importResultFile(input)).resultFileId,
    imported.resultFileId
  );
  assert.deepEqual(await state(), expected);
  await db.exec("UPDATE client_documents SET content_sha256='changed'");
  assert.equal((await state()).valid, 0);
});

test('summary errors return 503, filters round trip, tied result pages do not lose rows', async (t) => {
  const { get, db } = await setup(t);
  const { importResultFile } = get('lib/results/importer');
  const measurements = Array.from({ length: 1011 }, (_, i) => ({
    identifier1: 'A,%',
    identifier2: 'S',
    species: i % 2 ? 'X' : null,
    identifier2Order: i < 10 ? 1 : null,
    sourceSheet: String(i),
    sourceRow: 1,
  }));
  const input = {
    client: { name: 'Fixture' },
    metadata: {
      fileName: 'test.xlsx',
      resultYear: 2026,
      analysisSeries: 'test',
    },
    relativePath: 'Results/test.xlsx',
    absolutePath: 'test.xlsx',
    storageOrigin: 'folder',
    bytes: new Uint8Array([1]),
    parsed: {
      measurements,
      identifier1Count: 1,
      speciesCount: 1,
      warnings: [],
    },
  };
  await importResultFile(input);
  const summary = get('app/api/operations/summary/route').GET;
  const stats = await (await summary()).json();
  assert.equal(stats.metrics.workbooks, 1);
  assert.equal(stats.metrics.measurements, 1011);
  assert.equal(stats.recentActivity[0].kind, 'workbook');
  const options = get('app/api/results/options/route').GET;
  const full = await (await options(new Request('http://localhost/'))).json();
  const packed = await (
    await options(new Request('http://localhost/?compact=1'))
  ).json();
  assert.equal(packed.count, 1011);
  assert.deepEqual(
    get('lib/results/options').unpackOptions(packed.packed),
    full.rows
  );
  const page = (params) =>
    get('app/api/results/data/route').GET(
      new Request('http://localhost/?' + new URLSearchParams(params))
    );
  const first = await (await page({})).json();
  assert.equal(first.measurements.length, 1000);
  assert.equal(first.measurementCount, 1011);
  assert.equal(first.resultFiles.length, 1);
  assert.equal(first.summary.species, 1);
  const cursor = { after: first.nextId, revision: first.revision };
  const last = await (await page(cursor)).json();
  assert.equal(last.nextId, null);
  assert.equal(last.resultFiles.length, 0);
  assert.equal(
    new Set([...first.measurements, ...last.measurements].map((r) => r.id))
      .size,
    1011
  );
  const filtered = await (
    await page({
      identifier1: 'A,%',
      species: 'X',
      clientId: first.measurements[0].client_id,
    })
  ).json();
  assert.equal(filtered.measurementCount, 505);
  await importResultFile(input);
  assert.equal((await page(cursor)).status, 409);
  await db.exec('DROP FUNCTION public.p2l_summary()');
  const response = await summary();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).metrics, undefined);
});

test('private source streaming handles full content, ranges, suffixes, HEAD and invalid ranges', async (t) => {
  const { get } = await setup(t);
  const { sourceResponse } = get('lib/knowledge/source-response');
  const file = fileURLToPath(import.meta.url);
  const data = readFileSync(file);
  const serve = (range, method = 'GET') =>
    sourceResponse(
      file,
      new Request('http://localhost/', {
        method,
        headers: range ? { range } : {},
      }),
      new Headers()
    );
  const full = await serve();
  assert.equal(full.status, 200);
  assert.match(full.headers.get('cache-control'), /private/);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), data);
  for (const [range, start, end] of [
    ['bytes=5-51', 5, 51],
    ['bytes=-12', data.length - 12, data.length - 1],
    ['bytes=123-', 123, data.length - 1],
  ]) {
    const partial = await serve(range);
    assert.equal(partial.status, 206);
    assert.equal(
      partial.headers.get('content-range'),
      `bytes ${start}-${end}/${data.length}`
    );
    assert.deepEqual(
      Buffer.from(await partial.arrayBuffer()),
      data.subarray(start, end + 1)
    );
  }
  assert.equal((await serve(null, 'HEAD')).body, null);
  for (const range of [
    'bytes=5-1',
    'bytes=-0',
    'bytes=' + data.length + '-',
    'bytes=1-3,8-11',
  ])
    assert.equal((await serve(range)).status, 416);
});
