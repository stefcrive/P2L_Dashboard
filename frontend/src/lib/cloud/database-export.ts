import 'server-only';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { get, put } from '@vercel/blob';
import { getCloudDatabase, type CloudDatabase } from './database';

// Preserve the v1 download format. The independent full backup worker also
// captures source blobs, sequence positions and tests an isolated restore.
async function* exportRows(tx: CloudDatabase) {
  const { rows: tables } = await tx.query<{
    schemaname: string;
    tablename: string;
  }>(
    "SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('public','kb','app_local') ORDER BY schemaname,tablename"
  );
  yield '{"format":"p2l-postgres-logical-export-v1","createdAt":' +
    JSON.stringify(new Date().toISOString()) +
    ',"tables":{';
  let firstTable = true;
  for (const table of tables) {
    const quote = (name: string) => '"' + name.replace(/"/g, '""') + '"';
    const name = table.schemaname + '.' + table.tablename;
    yield (firstTable ? '' : ',') + JSON.stringify(name) + ':[';
    firstTable = false;
    await tx.query(
      `DECLARE export_rows NO SCROLL CURSOR FOR SELECT * FROM ${quote(table.schemaname)}.${quote(table.tablename)}`
    );
    let first = true;
    while (true) {
      const { rows } = await tx.query('FETCH FORWARD 100 FROM export_rows');
      if (!rows.length) break;
      for (const row of rows) {
        yield (first ? '' : ',') + JSON.stringify(row);
        first = false;
      }
    }
    await tx.query('CLOSE export_rows');
    yield ']';
  }
  yield '}}';
}

export async function exportDatabase() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'p2l-export-'));
  const file = path.join(dir, 'data.json');
  try {
    await getCloudDatabase().transaction(async (tx) => {
      await tx.query(
        'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
      );
      await pipeline(
        exportRows(tx),
        createWriteStream(file, { flags: 'wx', mode: 0o600 })
      );
    });
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    const digest = hash.digest('hex');
    const key = 'documents/' + digest;
    await put(key, createReadStream(file), {
      access: 'private',
      multipart: true,
      addRandomSuffix: false,
      allowOverwrite: true,
    });
    const result = await get(key, { access: 'private' });
    if (!result || result.statusCode !== 200)
      throw new Error('Backup unavailable.');
    const reader = result.stream.getReader();
    const verify = createHash('sha256');
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      verify.update(value);
    }
    if (verify.digest('hex') !== digest)
      throw new Error('Backup verification failed.');
    return {
      destination: 'blob://' + digest,
      sizeBytes: (await fs.stat(file)).size,
    };
  } finally {
    await fs.rm(file, { force: true });
    await fs.rmdir(dir);
  }
}
