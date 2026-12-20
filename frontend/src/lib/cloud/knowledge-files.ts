import 'server-only';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { get } from '@vercel/blob';
import { cloudEnabled, getCloudDatabase } from './database';
import { storeCloudDocument } from './files';

const ROOT = '/tmp/p2l-knowledge';
function relativePath(input: string) {
  const relative = path.relative(ROOT, path.resolve(ROOT, input));
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Invalid knowledge source path.');
  return relative.split(path.sep).join('/');
}
async function database() {
  const db = getCloudDatabase();
  await db.query(
    'CREATE TABLE IF NOT EXISTS kb.cloud_files (path TEXT PRIMARY KEY, reference TEXT NOT NULL)'
  );
  return db;
}
export async function persistKnowledgeFile(input: string) {
  if (!cloudEnabled()) return;
  const name = relativePath(input);
  const reference = await storeCloudDocument(await fs.readFile(input));
  await (
    await database()
  ).query(
    'INSERT INTO kb.cloud_files(path,reference) VALUES($1,$2) ON CONFLICT(path) DO UPDATE SET reference=EXCLUDED.reference',
    [name, reference]
  );
}
export async function hydrateKnowledgePath(
  input: string,
  expectedDigest?: string
) {
  if (!cloudEnabled()) {
    if (expectedDigest) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(input)) hash.update(chunk);
      if (hash.digest('hex') !== expectedDigest)
        throw new Error('The indexed source version is unavailable.');
    }
    return;
  }
  const name = relativePath(input);
  const rows = (
    await (
      await database()
    ).query<{ path: string; reference: string }>(
      'SELECT path,reference FROM kb.cloud_files WHERE path=$1 OR starts_with(path,$2)',
      [name, name + '/']
    )
  ).rows;
  if (
    expectedDigest &&
    (rows.length !== 1 ||
      rows[0].path !== name ||
      rows[0].reference !== 'blob://' + expectedDigest)
  )
    throw new Error('The indexed source version is unavailable.');
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, rows.length) }, async () => {
      while (index < rows.length) {
        const row = rows[index++];
        const destination = path.resolve(ROOT, row.path);
        relativePath(destination);
        if (!/^blob:\/\/[a-f0-9]{64}$/.test(row.reference))
          throw new Error('Invalid knowledge source reference.');
        const digest = row.reference.slice(7);
        try {
          const hash = createHash('sha256');
          for await (const chunk of createReadStream(destination))
            hash.update(chunk);
          if (hash.digest('hex') === digest) continue;
        } catch {
          /* Hydrate a cold cache below. */
        }
        const result = await get(`documents/${digest}`, { access: 'private' });
        if (!result || result.statusCode !== 200)
          throw new Error('The stored knowledge source is unavailable.');
        await fs.mkdir(path.dirname(destination), { recursive: true });
        const temporary = destination + '.' + randomUUID() + '.part';
        try {
          const hash = createHash('sha256');
          const chunks = async function* () {
            const reader = result!.stream!.getReader();
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                hash.update(value);
                yield value;
              }
            } finally {
              await reader.cancel();
            }
          };
          await pipeline(
            chunks(),
            createWriteStream(temporary, { flags: 'wx', mode: 0o600 })
          );
          if (hash.digest('hex') !== digest)
            throw new Error('Knowledge source integrity check failed.');
          await fs.rename(temporary, destination);
        } finally {
          await fs.rm(temporary, { force: true });
        }
      }
    })
  );
}
