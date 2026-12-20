import 'server-only';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ParsedMessage } from './types';

type Reader = {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};
const archiveRoot = 'Raw ISOGEOCHEM data';
const protectedDirectory =
  /(^|\/)(Raw ISOGEOCHEM data( backup)?|Merged_text_files|cleanup_audit)(\/|$)/i;

export function reviewFingerprint(subject: string, content: string) {
  return createHash('sha256')
    .update(`${subject.trim().toLowerCase()}\n${content.trim()}`)
    .digest('hex');
}

// A directory can contain original backups and individual uncleaned posts.
// Only the registered top-level cleaned files may be submitted.
export async function archiveFiles(
  db: Reader,
  root: string,
  requested: string
) {
  const relative = path.relative(root, requested).split(path.sep).join('/');
  if (!protectedDirectory.test(relative)) return null;
  if (relative !== archiveRoot && path.posix.dirname(relative) !== archiveRoot)
    throw new Error('Only registered cleaned archive files may be ingested.');
  const { rows } = await db.query<{ source_path: string }>(
    `SELECT source_path FROM kb.cleanup_files
    WHERE active AND ($1='Raw ISOGEOCHEM data' OR source_path=$1) ORDER BY source_path`,
    [relative]
  );
  if (!rows.length)
    throw new Error('No verified cleanup manifest is active for this path.');
  return rows.map((row) => {
    if (
      path.posix.dirname(row.source_path) !== archiveRoot ||
      !/^Raw ISOGEOCHEM data\/[^/\\]+\.txt$/i.test(row.source_path)
    )
      throw new Error('Invalid archive manifest path.');
    return path.resolve(root, row.source_path);
  });
}

export async function publicationPlan(
  db: Reader,
  sourcePath: string,
  digest: string,
  messages: ParsedMessage[]
) {
  const files = await db.query<{
    source_path: string;
    cleanup_version: string;
    clean_sha256: string;
    active: boolean;
    retained: number;
    review_count: number;
  }>(
    `
    SELECT source_path,cleanup_version,clean_sha256,active,retained,review_count FROM kb.cleanup_files
    WHERE source_path=$1 OR raw_sha256=$2 OR clean_sha256=$2`,
    [sourcePath, digest]
  );
  const file = files.rows.find(
    (row) =>
      row.active &&
      row.source_path === sourcePath &&
      row.clean_sha256 === digest
  );
  if ((protectedDirectory.test(sourcePath) || files.rows.length) && !file)
    throw new Error(
      'Unregistered archive version. Reconcile the source and review decisions before ingestion.'
    );
  const bindingRows = file
    ? (
        await db.query<{
          source_ordinal: number;
          fingerprint: string;
          requires_review: boolean;
          approved: boolean;
        }>(
          `
    SELECT b.source_ordinal,b.fingerprint,b.requires_review,
      (r.status='kept' AND r.stable_id=b.stable_id AND r.content_fingerprint=b.fingerprint) AS approved
    FROM kb.cleanup_bindings b LEFT JOIN kb.review_items r ON r.id=b.review_id
    WHERE b.source_path=$1 AND b.cleanup_version=$2`,
          [sourcePath, file.cleanup_version]
        )
      ).rows
    : [];
  if (
    file &&
    (bindingRows.length !== Number(file.review_count) ||
      Number(file.retained) !== messages.length)
  )
    throw new Error(
      'Archive counts changed. Reconcile the cleanup audit before ingestion.'
    );
  const bindings = new Map(
    bindingRows.map((row) => [Number(row.source_ordinal), row])
  );
  const decisions = await db.query<{
    source_ordinal: number;
    content_fingerprint: string;
    status: string;
  }>(
    `
    SELECT source_ordinal,content_fingerprint,status FROM kb.review_items WHERE source_path=$1`,
    [sourcePath]
  );
  const byOrdinal = new Map<number, typeof decisions.rows>();
  for (const row of decisions.rows) {
    const key = Number(row.source_ordinal);
    const group = byOrdinal.get(key) ?? [];
    group.push(row);
    byOrdinal.set(key, group);
  }
  const approved: ParsedMessage[] = [];
  const stamp = createHash('sha256');
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (file && i !== m.sourceOrdinal)
      throw new Error('Unexpected cleaned message order.');
    const fingerprint = reviewFingerprint(m.subjectNormalized, m.cleanText);
    const binding = bindings.get(m.sourceOrdinal);
    if (binding && binding.fingerprint !== fingerprint)
      throw new Error(
        'Review fingerprint changed. Reconcile the message before ingestion.'
      );
    if (binding && (!binding.approved || binding.requires_review)) continue;
    if (
      byOrdinal
        .get(m.sourceOrdinal)
        ?.some(
          (r) => r.status !== 'kept' || r.content_fingerprint !== fingerprint
        )
    )
      continue;
    stamp.update(m.sourceOrdinal + ':' + fingerprint + '\n');
    approved.push(m);
  }
  return {
    messages: approved,
    stamp: stamp.digest('hex'),
    held: messages.length - approved.length,
  };
}

export async function verifyRegisteredAudit(db: Reader) {
  const { rows } = await db.query<{
    files: number;
    expected: number;
    matched: number;
  }>(`
    SELECT count(*)::int files,coalesce(sum(f.review_count),0)::int expected,
      (SELECT count(*)::int FROM kb.cleanup_bindings b JOIN kb.cleanup_files a USING(source_path,cleanup_version)
       JOIN kb.review_items r ON r.id=b.review_id AND r.source_path=b.source_path
         AND r.source_ordinal=b.source_ordinal AND r.stable_id=b.stable_id AND r.content_fingerprint=b.fingerprint
       WHERE a.active AND NOT b.requires_review) matched
    FROM kb.cleanup_files f WHERE f.active`);
  const { files, expected, matched } = rows[0];
  if (!files) return null;
  if (expected !== matched)
    throw new Error(
      'Cleanup decisions differ from the registered archive. Reconcile before continuing.'
    );
  return {
    files,
    verified: matched,
    imported: 0,
    review: matched,
    quarantined: 0,
  };
}
