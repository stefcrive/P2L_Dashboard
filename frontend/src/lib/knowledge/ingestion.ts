import { hydrateKnowledgePath } from '@/lib/cloud/knowledge-files';
import 'server-only';

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { chunkMessage } from './chunker';
import {
  archiveFiles,
  publicationPlan,
  reviewFingerprint,
} from './publication';
import {
  assertPathInsideRepository,
  getKnowledgeConfig,
  getWorkspaceEnvironmentValue,
} from './config';
import { asVectorLiteral, getKnowledgeDatabase } from './db';
import { createEmbeddings, enrichMessageBatch, hasOpenAIKey } from './openai';
import {
  parseKnowledgeDocument,
  SUPPORTED_SOURCE_EXTENSIONS,
} from './document-parser';
import {
  createIngestionReviewCandidate,
  stageIngestionReviewCandidates,
} from './review';
import type {
  EnrichmentResult,
  IngestionJobOptions,
  JobStatus,
  ParsedMessage,
  ParsedVisualAsset,
} from './types';

const ENRICHMENT_BATCH_SIZE = 6;
const EMBEDDING_BATCH_SIZE = 32;

function positiveIntegerEnvironment(name: string, fallback: number) {
  const parsed = Number.parseInt(
    getWorkspaceEnvironmentValue(name) ?? String(fallback),
    10
  );
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function yieldToEventLoop() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

type Queryable = {
  query<T>(query: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

function distinct(values: string[]) {
  return Array.from(
    new Set(values.map((value) => value.trim()).filter(Boolean))
  );
}

async function walkSourceFiles(sourcePath: string): Promise<string[]> {
  const stat = await fs.stat(sourcePath);
  if (stat.isFile()) {
    if (
      !SUPPORTED_SOURCE_EXTENSIONS.has(path.extname(sourcePath).toLowerCase())
    ) {
      throw new Error(
        'Knowledge ingestion accepts text, Markdown, CSV, TSV, Excel, PDF, PNG, JPEG, WEBP, and GIF files.'
      );
    }
    return [sourcePath];
  }
  if (!stat.isDirectory())
    throw new Error('The knowledge source is not a file or directory.');

  const files: string[] = [];
  const pending = [sourcePath];
  while (pending.length) {
    const directory = pending.pop()!;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (
          !/^(?:Raw ISOGEOCHEM data(?: backup)?|Merged_text_files|cleanup_audit)$/i.test(
            entry.name
          )
        )
          pending.push(entryPath);
      } else if (
        entry.isFile() &&
        SUPPORTED_SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        files.push(entryPath);
      }
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function validateJobOptions(options: IngestionJobOptions) {
  if (!['parse_only', 'indexed', 'enriched'].includes(options.mode)) {
    throw new Error('Invalid ingestion mode.');
  }
  if (options.embeddingDimensions !== 1024) {
    throw new Error('This knowledge schema uses 1024-dimensional embeddings.');
  }
  if (options.chunkTargetTokens < 200 || options.chunkTargetTokens > 1600) {
    throw new Error('Chunk target must be between 200 and 1600 tokens.');
  }
  if (
    options.chunkOverlapTokens < 0 ||
    options.chunkOverlapTokens > 400 ||
    options.chunkOverlapTokens >= options.chunkTargetTokens
  ) {
    throw new Error(
      'Chunk overlap must be smaller than the target and at most 400 tokens.'
    );
  }
  if (options.mode !== 'parse_only' && !hasOpenAIKey()) {
    throw new Error(
      'OPENAI_API_KEY is required for indexed or enriched ingestion.'
    );
  }
}

export async function createIngestionJob(options: IngestionJobOptions) {
  validateJobOptions(options);
  const config = getKnowledgeConfig();
  const requestedPath = path.isAbsolute(options.sourcePath)
    ? options.sourcePath
    : path.resolve(config.repositoryRoot, options.sourcePath);
  await hydrateKnowledgePath(requestedPath);
  const sourcePath = assertPathInsideRepository(requestedPath);
  const listed = await archiveFiles(
    await getKnowledgeDatabase(),
    config.repositoryRoot,
    sourcePath
  );
  if (!listed && sourcePath === path.resolve(config.repositoryRoot))
    throw new Error('Select a specific source directory.');
  const files = listed ?? (await walkSourceFiles(sourcePath));
  if (!files.length) {
    throw new Error(
      'No supported files were found. Add text, Markdown, CSV, TSV, Excel, PDF, PNG, JPEG, WEBP, or GIF files.'
    );
  }
  const fileRecords = await Promise.all(
    files.map(async (filePath) => ({
      filePath,
      stat: await fs.stat(filePath),
    }))
  );
  const maximumFileBytes =
    positiveIntegerEnvironment('KNOWLEDGE_MAX_SOURCE_FILE_MB', 128) * 1_048_576;
  const oversized = fileRecords.filter(
    ({ stat }) => stat.size > maximumFileBytes
  );
  if (oversized.length) {
    throw new Error(
      `${oversized.length} source file(s) exceed the ${Math.round(
        maximumFileBytes / 1_048_576
      )} MB safety limit. Split large conversations or raise KNOWLEDGE_MAX_SOURCE_FILE_MB deliberately.`
    );
  }

  const database = await getKnowledgeDatabase();
  const defaultEngine = await database.query<{ id: number }>(
    `SELECT id FROM kb.engines WHERE system_key = 'isogeochem' LIMIT 1`
  );
  const targetEngineId =
    options.engineId ??
    (defaultEngine.rows[0] ? Number(defaultEngine.rows[0].id) : null);
  return database.transaction(async (transaction) => {
    const duplicate = await transaction.query<{ id: number }>(
      `SELECT id
       FROM kb.ingestion_jobs
       WHERE source_path = $1
         AND mode = $2
         AND engine_id IS NOT DISTINCT FROM $8
         AND enrichment_model IS NOT DISTINCT FROM $3
         AND embedding_model IS NOT DISTINCT FROM $4
         AND embedding_dimensions = $5
         AND chunk_target_tokens = $6
         AND chunk_overlap_tokens = $7
         AND technical_review_enabled = $9
         AND status IN ('queued', 'running', 'paused')
       ORDER BY created_at DESC
       LIMIT 1`,
      [
        sourcePath,
        options.mode,
        options.mode === 'enriched' ? options.enrichmentModel : null,
        options.mode === 'parse_only' ? null : options.embeddingModel,
        options.embeddingDimensions,
        options.chunkTargetTokens,
        options.chunkOverlapTokens,
        targetEngineId,
        options.technicalReviewEnabled,
      ]
    );
    if (duplicate.rows[0]) {
      return {
        jobId: Number(duplicate.rows[0].id),
        totalFiles: files.length,
        reused: true,
      };
    }

    const inserted = await transaction.query<{ id: number }>(
      `INSERT INTO kb.ingestion_jobs (
        mode, source_path, enrichment_model, embedding_model, embedding_dimensions,
        engine_id, technical_review_enabled, chunk_target_tokens,
        chunk_overlap_tokens, total_files
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING id`,
      [
        options.mode,
        sourcePath,
        options.mode === 'enriched' ? options.enrichmentModel : null,
        options.mode === 'parse_only' ? null : options.embeddingModel,
        options.embeddingDimensions,
        targetEngineId,
        options.technicalReviewEnabled,
        options.chunkTargetTokens,
        options.chunkOverlapTokens,
        files.length,
      ]
    );
    const jobId = Number(inserted.rows[0].id);
    for (const { filePath, stat } of fileRecords) {
      await transaction.query(
        `INSERT INTO kb.job_files (job_id, source_path, source_name, byte_size, relative_path)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          jobId,
          filePath,
          path.basename(filePath),
          stat.size,
          path
            .relative(config.repositoryRoot, filePath)
            .split(path.sep)
            .join('/'),
        ]
      );
    }
    return { jobId, totalFiles: files.length };
  });
}

type Claim = { id: number; version: number };
class LostClaim extends Error {
  constructor() {
    super('This file was reclaimed by another worker.');
  }
}

async function lockClaim(tx: Queryable, file: Claim) {
  const { rows } = await tx.query(
    "SELECT id FROM kb.job_files WHERE id=$1 AND claim_version=$2 AND status='running' FOR UPDATE",
    [file.id, file.version]
  );
  if (!rows.length) throw new LostClaim();
}

async function updateStages(
  database: Queryable,
  jobId: number,
  file: Claim,
  stage: string
) {
  const { rows } = await database.query(
    `WITH updated AS (
    UPDATE kb.job_files SET stage=$3,updated_at=now()
    WHERE id=$1 AND claim_version=$2 AND status='running' RETURNING job_id
   )
   UPDATE kb.ingestion_jobs SET stage=$3,heartbeat_at=now(),updated_at=now()
   WHERE id=$4 AND id IN (SELECT job_id FROM updated) RETURNING id`,
    [file.id, file.version, stage, jobId]
  );
  if (!rows.length) throw new LostClaim();
}

function validBatch(value: unknown, count: number): value is number[][] {
  return (
    Array.isArray(value) &&
    value.length === count &&
    value.every(
      (v) => Array.isArray(v) && v.length === 1024 && v.every(Number.isFinite)
    )
  );
}

// Only vectors and an input fingerprint are durable. A job restart can use a
// completed batch only for identical input, model, parser and review decisions.
async function embedBatch(
  file: Claim,
  start: number,
  texts: string[],
  model: string,
  dimensions: number,
  stamp: string
) {
  const db = await getKnowledgeDatabase();
  const fingerprint = sha256(JSON.stringify([model, dimensions, stamp, texts]));
  const { rows } = await db.query<{ vectors: number[][] | null }>(
    `SELECT array_to_json(b.vectors) AS vectors FROM kb.job_files f
    LEFT JOIN kb.embedding_batches b ON b.file_id=f.id AND b.batch_start=$3 AND b.fingerprint=$4
    WHERE f.id=$1 AND f.claim_version=$2 AND f.status='running'`,
    [file.id, file.version, start, fingerprint]
  );
  if (!rows[0]) throw new LostClaim();
  const cached = rows[0].vectors;
  if (validBatch(cached, texts.length)) return cached;
  // Never wait on the provider with an open database transaction.
  const vectors = await createEmbeddings(texts, model, dimensions);
  if (!validBatch(vectors, texts.length))
    throw new Error(
      'Invalid or incomplete embeddings. Previous version retained.'
    );
  await db.transaction(async (tx) => {
    await lockClaim(tx, file);
    await tx.query(
      `INSERT INTO kb.embedding_batches(file_id,batch_start,fingerprint,vectors)
     VALUES($1,$2,$3,$4::real[][])
     ON CONFLICT(file_id,batch_start) DO UPDATE SET fingerprint=excluded.fingerprint,vectors=excluded.vectors`,
      [
        file.id,
        start,
        fingerprint,
        '{' + vectors.map((v) => '{' + v.join(',') + '}').join(',') + '}',
      ]
    );
    await tx.query(
      `WITH updated AS (
     UPDATE kb.job_files SET embedded_chunks=$2, updated_at=now() WHERE id=$1 RETURNING job_id)
     UPDATE kb.ingestion_jobs SET heartbeat_at=now(),updated_at=now() WHERE id IN (SELECT job_id FROM updated)`,
      [file.id, start + texts.length]
    );
  });
  return vectors;
}

async function claimNextFile(jobId: number) {
  const database = await getKnowledgeDatabase();
  return database.transaction(async (transaction) => {
    const jobResult = await transaction.query<{ status: JobStatus }>(
      'SELECT status FROM kb.ingestion_jobs WHERE id=$1 FOR UPDATE',
      [jobId]
    );
    const job = jobResult.rows[0];
    if (!job) throw new Error('Ingestion job not found.');
    if (
      job.status === 'paused' ||
      job.status === 'cancelled' ||
      job.status === 'completed'
    ) {
      return null;
    }
    // Read after acquiring the job lock so a waiting PostgreSQL claimant
    // observes the winner's file update under READ COMMITTED.
    const running = await transaction.query(
      "SELECT 1 FROM kb.job_files WHERE job_id=$1 AND status='running' LIMIT 1",
      [jobId]
    );
    if (running.rows.length) return { busy: true as const };
    const next = await transaction.query<{
      id: number;
      source_path: string;
      source_name: string;
      byte_size: number;
    }>(
      `SELECT id, source_path, source_name, byte_size
       FROM kb.job_files
       WHERE job_id = $1 AND status = 'queued'
       ORDER BY id
       LIMIT 1 FOR UPDATE`,
      [jobId]
    );
    const file = next.rows[0];
    if (!file) return null;
    const claim = await transaction.query<{ claim_version: number }>(
      `UPDATE kb.job_files SET status='running',stage='parse',started_at=now(),updated_at=now(),claim_version=claim_version+1
         WHERE id=$1 RETURNING claim_version`,
      [file.id]
    );
    await transaction.query(
      `UPDATE kb.ingestion_jobs
       SET status = 'running', stage = 'parse', current_file = $2,
           started_at = coalesce(started_at, now()), heartbeat_at = now(), updated_at = now()
       WHERE id = $1`,
      [jobId, file.source_name]
    );
    return {
      busy: false as const,
      version: Number(claim.rows[0].claim_version),
      id: Number(file.id),
      sourcePath: file.source_path,
      sourceName: file.source_name,
      byteSize: Number(file.byte_size),
    };
  });
}

async function getJobOptions(jobId: number) {
  const database = await getKnowledgeDatabase();
  const result = await database.query<{
    mode: IngestionJobOptions['mode'];
    enrichment_model: string | null;
    embedding_model: string | null;
    embedding_dimensions: number;
    chunk_target_tokens: number;
    chunk_overlap_tokens: number;
    engine_id: number | null;
    technical_review_enabled: boolean;
  }>(
    `SELECT mode, enrichment_model, embedding_model, embedding_dimensions,
            chunk_target_tokens, chunk_overlap_tokens, engine_id,
            technical_review_enabled
     FROM kb.ingestion_jobs WHERE id = $1`,
    [jobId]
  );
  if (!result.rows[0]) throw new Error('Ingestion job not found.');
  return result.rows[0];
}

async function enrichMessages(messages: ParsedMessage[], model: string) {
  const results = new Map<string, EnrichmentResult>();
  for (let index = 0; index < messages.length; index += ENRICHMENT_BATCH_SIZE) {
    const batch = messages.slice(index, index + ENRICHMENT_BATCH_SIZE);
    const batchResults = await enrichMessageBatch(batch, model);
    for (const [stableId, enrichment] of Array.from(batchResults.entries())) {
      results.set(stableId, enrichment);
    }
  }
  return results;
}

function mergedMetadata(
  message: ParsedMessage,
  enrichment: EnrichmentResult | undefined
) {
  if (!enrichment) return message.deterministicMetadata;
  const deterministic = message.deterministicMetadata as Record<
    string,
    string[]
  >;
  return {
    ...message.deterministicMetadata,
    products: distinct([
      ...(deterministic.products ?? []),
      ...enrichment.products,
    ]),
    components: distinct([
      ...(deterministic.components ?? []),
      ...enrichment.components,
    ]),
    technologies: distinct([
      ...(deterministic.technologies ?? []),
      ...enrichment.technologies,
    ]),
    methods: distinct([
      ...(deterministic.methods ?? []),
      ...enrichment.methods,
    ]),
    isotopes: distinct([
      ...(deterministic.isotopes ?? []),
      ...enrichment.isotopes,
    ]),
    errorCodes: distinct([
      ...(deterministic.errorCodes ?? []),
      ...enrichment.errorCodes,
    ]),
    enrichmentWarnings: enrichment.warnings,
    enrichmentIsDerived: true,
  };
}

async function findReusableSource(
  sourcePath: string,
  fileSha: string,
  mode: IngestionJobOptions['mode'],
  embeddingModel: string | null,
  enrichmentModel: string | null,
  targetTokens: number,
  overlapTokens: number,
  parserVersion: string,
  publicationStamp: string,
  technicalReviewEnabled: boolean
) {
  const database = await getKnowledgeDatabase();
  const result = await database.query<{
    id: number;
    message_count: number;
    chunk_count: number;
    embedded_count: number;
    model_count: number;
    metadata: Record<string, unknown>;
    status: string;
  }>(
    `SELECT s.id, s.message_count, s.chunk_count, s.metadata,s.status,
       count(c.embedding)::integer AS embedded_count,
       count(c.embedding) FILTER (WHERE c.embedding_model = $3)::integer AS model_count
     FROM kb.sources s
     LEFT JOIN kb.chunks c ON c.source_id = s.id
     WHERE s.source_path = $1 AND s.sha256 = $2
     GROUP BY s.id`,
    [sourcePath, fileSha, embeddingModel]
  );
  const source = result.rows[0];
  if (!source) return { sourceId: null, reusable: false };
  const chunkCount = Number(source.chunk_count);
  const metadata = source.metadata ?? {};
  const baseCompatible =
    ['indexed', 'warning'].includes(source.status) &&
    metadata.publicationStamp === publicationStamp &&
    metadata.technicalReviewEnabled === technicalReviewEnabled &&
    metadata.parser === parserVersion &&
    Number(metadata.chunkTargetTokens) === targetTokens &&
    Number(metadata.chunkOverlapTokens) === overlapTokens;
  const enrichedCompatible =
    mode !== 'enriched' ||
    (metadata.ingestionMode === 'enriched' &&
      metadata.enrichmentModel === enrichmentModel);
  const reusable =
    baseCompatible &&
    enrichedCompatible &&
    Number(source.message_count) > 0 &&
    (mode === 'parse_only' ||
      (chunkCount > 0 &&
        Number(source.embedded_count) === chunkCount &&
        Number(source.model_count) === chunkCount));
  return { sourceId: Number(source.id), reusable };
}

async function persistFile(params: {
  file: Claim;
  sourceId: number | null;
  relativeSourcePath: string;
  sourceName: string;
  fileSha: string;
  byteSize: number;
  modifiedAt: string;
  messages: ParsedMessage[];
  originalMessages: ParsedMessage[];
  publicationStamp: string;
  enrichments: Map<string, EnrichmentResult>;
  embeddings: number[][];
  embeddingModel: string | null;
  ingestionMode: IngestionJobOptions['mode'];
  enrichmentModel: string | null;
  targetTokens: number;
  overlapTokens: number;
  parserVersion: string;
  sourceFormat: string;
  engineId: number | null;
  technicalReviewEnabled: boolean;
}) {
  const database = await getKnowledgeDatabase();
  let embeddingCursor = 0;
  return database.transaction(async (transaction) => {
    await lockClaim(transaction, params.file);
    await transaction.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      params.relativeSourcePath,
    ]);
    const current = await publicationPlan(
      transaction,
      params.relativeSourcePath,
      params.fileSha,
      params.originalMessages
    );
    if (current.stamp !== params.publicationStamp)
      throw new Error('Review decisions changed. Retry this file.');
    const prior = await transaction.query<{ id: number }>(
      `SELECT id FROM kb.sources
      WHERE source_path=$1 AND status IN ('indexed','warning') ORDER BY updated_at DESC,id DESC LIMIT 1 FOR UPDATE`,
      [params.relativeSourcePath]
    );
    if (params.ingestionMode === 'parse_only') {
      const active = await transaction.query(
        "SELECT 1 FROM kb.sources WHERE source_path=$1 AND status IN ('indexed','warning') AND coalesce(metadata->>'ingestionMode','')<>'parse_only' LIMIT 1",
        [params.relativeSourcePath]
      );
      if (active.rows.length)
        throw new Error('A parse-only pass cannot replace a published index.');
    }
    // Save only citation identities. Never retain evidence text in redirects.
    await transaction.query(
      `INSERT INTO kb.passage_history(chunk_id,source_path,stable_id,chunk_index,content_sha256)
      SELECT c.id,s.source_path,m.stable_id,c.chunk_index,c.content_sha256
      FROM kb.visible_chunks c JOIN kb.messages m ON m.id=c.message_id JOIN kb.sources s ON s.id=c.source_id
      WHERE s.source_path=$1 ON CONFLICT DO NOTHING`,
      [params.relativeSourcePath]
    );
    let sourceId = params.sourceId;
    if (sourceId) {
      await transaction.query(`DELETE FROM kb.messages WHERE source_id = $1`, [
        sourceId,
      ]);
      await transaction.query(
        `UPDATE kb.sources
         SET status = 'processing', byte_size = $2, modified_at = $3::timestamptz,
             format = $4,
             message_count = 0, chunk_count = 0, warning_count = 0, updated_at = now()
         WHERE id = $1`,
        [sourceId, params.byteSize, params.modifiedAt, params.sourceFormat]
      );
    } else {
      const inserted = await transaction.query<{ id: number }>(
        `INSERT INTO kb.sources (
          source_path, source_name, sha256, byte_size, modified_at, format, status
        ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, 'processing')
        RETURNING id`,
        [
          params.relativeSourcePath,
          params.sourceName,
          params.fileSha,
          params.byteSize,
          params.modifiedAt,
          params.sourceFormat,
        ]
      );
      sourceId = Number(inserted.rows[0].id);
    }
    await transaction.query(
      `UPDATE kb.sources SET status = 'obsolete', updated_at = now()
         WHERE source_path = $1 AND id <> $2 AND status <> 'obsolete'`,
      [params.relativeSourcePath, sourceId]
    );

    const priorSource = prior.rows[0]?.id;
    if (priorSource && Number(priorSource) !== sourceId) {
      // Carry explicit exclusions to the replacement, even when it was
      // submitted to the same engine again.
      await transaction.query(
        `INSERT INTO kb.engine_sources(engine_id,source_id,enabled)
        SELECT engine_id,$1,false FROM kb.engine_sources WHERE source_id=$2 AND NOT enabled
        ON CONFLICT(engine_id,source_id) DO UPDATE SET enabled=false,updated_at=now()`,
        [sourceId, priorSource]
      );
    }
    if (params.engineId) {
      await transaction.query(
        `INSERT INTO kb.engine_sources (engine_id, source_id, enabled)
         VALUES ($1, $2, true)
         ON CONFLICT (engine_id, source_id)
         DO NOTHING`,
        [params.engineId, sourceId]
      );
    }

    let chunkCount = 0;
    let warningCount = 0;
    for (
      let messageIndex = 0;
      messageIndex < params.messages.length;
      messageIndex += 1
    ) {
      const message = params.messages[messageIndex];
      const enrichment = params.enrichments.get(message.stableId);
      const metadata = {
        ...mergedMetadata(message, enrichment),
        reviewFingerprint: reviewFingerprint(
          message.subjectNormalized,
          message.cleanText
        ),
      };
      const insertedMessage = await transaction.query<{ id: number }>(
        `INSERT INTO kb.messages (
          source_id, source_ordinal, stable_id, thread_key, subject_raw,
          subject_normalized, author_raw, author_display, author_email_hash,
          date_raw, message_date, body_raw, body_new, quoted_history,
          signature_text, clean_text, start_offset, end_offset, start_line,
          end_line, relevance, summary, metadata, parser_warnings
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz,
          $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22,
          $23::jsonb, $24::jsonb
        ) RETURNING id`,
        [
          sourceId,
          message.sourceOrdinal,
          message.stableId,
          message.threadKey,
          message.subjectRaw,
          message.subjectNormalized,
          message.authorRaw,
          message.authorDisplay,
          message.authorEmailHash,
          message.dateRaw,
          message.dateIso,
          message.bodyRaw,
          message.bodyNew,
          message.quotedHistory,
          message.signatureText,
          message.cleanText,
          message.startOffset,
          message.endOffset,
          message.startLine,
          message.endLine,
          enrichment?.relevance ?? 'unknown',
          enrichment?.summary ?? '',
          JSON.stringify(metadata),
          JSON.stringify(message.warnings),
        ]
      );
      const messageId = Number(insertedMessage.rows[0].id);
      if (params.technicalReviewEnabled) {
        await createIngestionReviewCandidate({
          database: transaction,
          message,
          messageId,
          sourceId,
          sourcePath: params.relativeSourcePath,
          sourceName: params.sourceName,
          enrichment,
        });
      }
      const chunks = chunkMessage(
        message,
        params.targetTokens,
        params.overlapTokens
      );
      let firstChunkId: number | null = null;
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        const chunk = chunks[chunkIndex];
        const chunkMetadata = { ...chunk.metadata, ...metadata };
        const embedding = params.embeddingModel
          ? params.embeddings[embeddingCursor++]
          : null;
        const insertedChunk = await transaction.query<{ id: number }>(
          `INSERT INTO kb.chunks (
            source_id, message_id, chunk_index, subject, content,
            contextual_content, content_sha256, approx_tokens, start_offset,
            end_offset, embedding, embedding_model, metadata
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
            $11::vector, $12, $13::jsonb
          ) RETURNING id`,
          [
            sourceId,
            messageId,
            chunk.chunkIndex,
            message.subjectNormalized,
            chunk.content,
            chunk.contextualContent,
            chunk.contentSha256,
            chunk.approxTokens,
            chunk.startOffset,
            chunk.endOffset,
            embedding ? asVectorLiteral(embedding) : null,
            params.embeddingModel,
            JSON.stringify(chunkMetadata),
          ]
        );
        if (chunkIndex === 0) {
          firstChunkId = Number(insertedChunk.rows[0].id);
        }
        chunkCount += 1;
        if (chunkIndex > 0 && chunkIndex % 50 === 0) {
          await yieldToEventLoop();
        }
      }
      const visualAsset = message.deterministicMetadata.visualAsset as
        | ParsedVisualAsset
        | undefined;
      if (visualAsset) {
        await transaction.query(
          `INSERT INTO kb.visual_assets (
             source_id, message_id, chunk_id, stable_id, page_number, kind,
             caption, description, alt_text, storage_path, mime_type, sha256,
             width, height, bbox, extraction_model, prompt_version, confidence,
             metadata
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
             $13, $14, $15::jsonb, $16, $17, $18, $19::jsonb
           )
           ON CONFLICT (source_id, stable_id) DO UPDATE SET
             message_id = excluded.message_id,
             chunk_id = excluded.chunk_id,
             page_number = excluded.page_number,
             kind = excluded.kind,
             caption = excluded.caption,
             description = excluded.description,
             alt_text = excluded.alt_text,
             storage_path = excluded.storage_path,
             mime_type = excluded.mime_type,
             sha256 = excluded.sha256,
             width = excluded.width,
             height = excluded.height,
             bbox = excluded.bbox,
             extraction_model = excluded.extraction_model,
             prompt_version = excluded.prompt_version,
             confidence = excluded.confidence,
             metadata = excluded.metadata,
             updated_at = now()`,
          [
            sourceId,
            messageId,
            firstChunkId,
            visualAsset.stableId,
            visualAsset.pageNumber,
            visualAsset.kind,
            visualAsset.caption,
            visualAsset.description,
            visualAsset.altText,
            visualAsset.storagePath,
            visualAsset.mimeType,
            visualAsset.sha256,
            visualAsset.width,
            visualAsset.height,
            JSON.stringify(visualAsset.bbox),
            visualAsset.extractionModel,
            visualAsset.promptVersion,
            visualAsset.confidence,
            JSON.stringify(visualAsset.metadata),
          ]
        );
      }
      warningCount += message.warnings.length;
      if (messageIndex > 0 && messageIndex % 25 === 0) {
        await yieldToEventLoop();
      }
    }

    if (
      !chunkCount ||
      (params.ingestionMode !== 'parse_only' &&
        embeddingCursor !== params.embeddings.length)
    )
      throw new Error('Incomplete index. Previous version retained.');
    await transaction.query(
      `UPDATE kb.sources
       SET status = $2, message_count = $3, chunk_count = $4,
           warning_count = $5, metadata = $6::jsonb, updated_at = now()
       WHERE id = $1`,
      [
        sourceId,
        warningCount ? 'warning' : 'indexed',
        params.messages.length,
        chunkCount,
        warningCount,
        JSON.stringify({
          parser: params.parserVersion,
          publicationStamp: params.publicationStamp,
          technicalReviewEnabled: params.technicalReviewEnabled,
          heldMessages: params.originalMessages.length - params.messages.length,
          sourceFormat: params.sourceFormat,
          ingestionMode: params.ingestionMode,
          enrichmentModel: params.enrichmentModel,
          chunkTargetTokens: params.targetTokens,
          chunkOverlapTokens: params.overlapTokens,
          embeddingModel: params.embeddingModel,
        }),
      ]
    );
    await transaction.query(
      `UPDATE kb.job_files SET status='completed', stage='complete',message_count=$2,
         chunk_count=$3, embedded_chunks=$4,warning_count=$5,finished_at=now(),updated_at=now()
       WHERE id=$1`,
      [
        params.file.id,
        params.messages.length,
        chunkCount,
        params.embeddings.length,
        warningCount,
      ]
    );
    await transaction.query(
      'DELETE FROM kb.embedding_batches WHERE file_id=$1',
      [params.file.id]
    );
    return { sourceId, chunkCount, warningCount };
  });
}

async function finalizeJob(jobId: number) {
  const database = await getKnowledgeDatabase();
  const totals = await database.query<{
    queued: number;
    running: number;
    completed: number;
    skipped: number;
    failed: number;
    messages: number;
    chunks: number;
    embedded: number;
  }>(
    `SELECT
      count(*) FILTER (WHERE status = 'queued')::integer AS queued,
      count(*) FILTER (WHERE status = 'running')::integer AS running,
      count(*) FILTER (WHERE status = 'completed')::integer AS completed,
      count(*) FILTER (WHERE status = 'skipped')::integer AS skipped,
      count(*) FILTER (WHERE status = 'failed')::integer AS failed,
      coalesce(sum(message_count), 0)::integer AS messages,
      coalesce(sum(chunk_count), 0)::integer AS chunks,
      coalesce(sum(embedded_chunks), 0)::integer AS embedded
     FROM kb.job_files WHERE job_id = $1`,
    [jobId]
  );
  const total = totals.rows[0];
  const finished = Number(total.queued) === 0 && Number(total.running) === 0;
  const status =
    finished && Number(total.failed) > 0
      ? 'failed'
      : finished
        ? 'completed'
        : 'running';
  await database.query(
    `UPDATE kb.ingestion_jobs SET
       status = CASE
         WHEN status = 'cancelled' THEN 'cancelled'
         WHEN status = 'paused' AND NOT $3 THEN 'paused'
         ELSE $2
       END,
       stage = CASE
         WHEN status IN ('paused', 'cancelled') AND NOT $3 THEN stage
         WHEN $3 THEN 'complete'
         ELSE stage
       END,
       processed_files = $4, skipped_files = $5, failed_files = $6,
       total_messages = $7, total_chunks = $8, embedded_chunks = $9,
       current_file = NULL,
       heartbeat_at = now(), finished_at = CASE
         WHEN status = 'cancelled' THEN coalesce(finished_at, now())
         WHEN $3 THEN now()
         ELSE NULL
       END,
       updated_at = now()
     WHERE id = $1`,
    [
      jobId,
      status,
      finished,
      Number(total.completed),
      Number(total.skipped),
      Number(total.failed),
      Number(total.messages),
      Number(total.chunks),
      Number(total.embedded),
    ]
  );
  return { finished, status };
}

export async function processJobStep(jobId: number) {
  const file = await claimNextFile(jobId);
  if (!file) return { ...(await finalizeJob(jobId)), processed: false };
  if (file.busy)
    return { finished: false, status: 'running', processed: false, busy: true };

  const database = await getKnowledgeDatabase();
  const options = await getJobOptions(jobId);
  try {
    await hydrateKnowledgePath(file.sourcePath);
    const rawBuffer = await fs.readFile(file.sourcePath);
    const fileSha = sha256(rawBuffer);
    await database.query(
      `UPDATE kb.job_files SET sha256 = $2 WHERE id = $1 AND claim_version=$3 AND status='running'`,
      [file.id, fileSha, file.version]
    );

    const config = getKnowledgeConfig();
    const relativeSourcePath = path
      .relative(config.repositoryRoot, file.sourcePath)
      .split(path.sep)
      .join('/');
    await updateStages(database, jobId, file, 'parse');
    const parsedDocument = await parseKnowledgeDocument(
      file.sourcePath,
      rawBuffer,
      { describeVisuals: options.mode !== 'parse_only' }
    );
    const parsedMessages = parsedDocument.messages;
    if (!parsedMessages.length)
      throw new Error('No valid source records were found.');
    const plan = await publicationPlan(
      database,
      relativeSourcePath,
      fileSha,
      parsedMessages
    );
    const messages = plan.messages;
    if (!messages.length)
      throw new Error(
        'All records are held for review or excluded. No index was changed.'
      );
    const reusable = await findReusableSource(
      relativeSourcePath,
      fileSha,
      options.mode,
      options.embedding_model,
      options.enrichment_model,
      Number(options.chunk_target_tokens),
      Number(options.chunk_overlap_tokens),
      parsedDocument.parserVersion,
      plan.stamp,
      options.technical_review_enabled
    );
    if (reusable.reusable) {
      await database.transaction(async (tx) => {
        await lockClaim(tx, file);
        if (options.engine_id && reusable.sourceId) {
          await tx.query(
            `INSERT INTO kb.engine_sources (engine_id, source_id, enabled)
           VALUES ($1, $2, true)
           ON CONFLICT (engine_id, source_id)
           DO NOTHING`,
            [options.engine_id, reusable.sourceId]
          );
        }
        await tx.query(
          `UPDATE kb.job_files
         SET status = 'skipped', stage = 'complete', finished_at = now(), updated_at = now()
         WHERE id = $1`,
          [file.id]
        );
        await tx.query('DELETE FROM kb.embedding_batches WHERE file_id=$1', [
          file.id,
        ]);
      });
      return { ...(await finalizeJob(jobId)), processed: true, skipped: true };
    }

    await updateStages(database, jobId, file, 'clean');
    let enrichments = new Map<string, EnrichmentResult>();
    if (options.mode === 'enriched') {
      await updateStages(database, jobId, file, 'enrich');
      enrichments = await enrichMessages(messages, options.enrichment_model!);
    }

    if (options.mode !== 'parse_only' && options.technical_review_enabled) {
      const pendingReview = await stageIngestionReviewCandidates({
        database,
        messages,
        sourcePath: relativeSourcePath,
        sourceName: file.sourceName,
        enrichments,
      });
      if (pendingReview > 0) {
        await database.transaction(async (tx) => {
          await lockClaim(tx, file);
          await tx.query(
            `UPDATE kb.job_files
           SET status = 'queued', stage = 'clean', warning_count = $2,
               embedded_chunks = 0, updated_at = now()
           WHERE id = $1`,
            [file.id, pendingReview]
          );
          await tx.query(
            `UPDATE kb.ingestion_jobs
           SET status = 'paused', stage = 'clean', current_file = NULL,
               heartbeat_at = now(), updated_at = now()
           WHERE id = $1`,
            [jobId]
          );
        });
        return {
          finished: false,
          status: 'paused' as const,
          processed: false,
          reviewRequired: true,
          pendingReview,
          file: file.sourceName,
        };
      }
    }

    const allChunks = messages.flatMap((message) =>
      chunkMessage(
        message,
        Number(options.chunk_target_tokens),
        Number(options.chunk_overlap_tokens)
      )
    );
    const maximumChunks = positiveIntegerEnvironment(
      'KNOWLEDGE_MAX_CHUNKS_PER_FILE',
      10_000
    );
    if (allChunks.length > maximumChunks) {
      throw new Error(
        `${file.sourceName} produced ${allChunks.length} chunks, above the ${maximumChunks} chunk safety limit. Split the source file before ingestion.`
      );
    }
    const embeddings: number[][] = [];
    if (options.mode !== 'parse_only') {
      await updateStages(database, jobId, file, 'embed');
      for (
        let index = 0;
        index < allChunks.length;
        index += EMBEDDING_BATCH_SIZE
      ) {
        const batch = allChunks.slice(index, index + EMBEDDING_BATCH_SIZE);
        embeddings.push(
          ...(await embedBatch(
            file,
            index,
            batch.map((c) => c.contextualContent),
            options.embedding_model!,
            Number(options.embedding_dimensions),
            JSON.stringify([fileSha, parsedDocument.parserVersion, plan.stamp])
          ))
        );
      }
    }

    await updateStages(database, jobId, file, 'index');
    const stat = await fs.stat(file.sourcePath);
    if (
      !allChunks.length ||
      (options.mode !== 'parse_only' &&
        (embeddings.length !== allChunks.length ||
          embeddings.some(
            (v) => v.length !== 1024 || v.some((n) => !Number.isFinite(n))
          )))
    )
      throw new Error(
        'Invalid or incomplete embeddings. Previous version retained.'
      );
    const persisted = await persistFile({
      file,
      originalMessages: parsedMessages,
      publicationStamp: plan.stamp,
      sourceId: reusable.sourceId,
      relativeSourcePath,
      sourceName: file.sourceName,
      fileSha,
      byteSize: rawBuffer.byteLength,
      modifiedAt: stat.mtime.toISOString(),
      messages,
      enrichments,
      embeddings,
      embeddingModel: options.embedding_model,
      ingestionMode: options.mode,
      enrichmentModel: options.enrichment_model,
      targetTokens: Number(options.chunk_target_tokens),
      overlapTokens: Number(options.chunk_overlap_tokens),
      parserVersion: parsedDocument.parserVersion,
      sourceFormat: parsedDocument.sourceFormat,
      engineId: options.engine_id ? Number(options.engine_id) : null,
      technicalReviewEnabled: options.technical_review_enabled,
    });
    return {
      ...(await finalizeJob(jobId)),
      processed: true,
      file: file.sourceName,
      messages: messages.length,
      chunks: persisted.chunkCount,
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unknown ingestion failure.';
    const failed = await database.query(
      `WITH owner AS (
        UPDATE kb.job_files SET status='failed', error=$2,finished_at=now(),updated_at=now()
        WHERE id=$1 AND claim_version=$3 AND status='running' RETURNING job_id)
       UPDATE kb.ingestion_jobs SET last_error=$2,heartbeat_at=now(),updated_at=now()
       WHERE id IN (SELECT job_id FROM owner) RETURNING id`,
      [file.id, message.slice(0, 4000), file.version]
    );
    if (!failed.rows.length)
      return {
        finished: false,
        status: 'running',
        processed: false,
        busy: true,
      };
    return {
      ...(await finalizeJob(jobId)),
      processed: true,
      failed: true,
      error: message,
    };
  }
}

export async function controlIngestionJob(
  jobId: number,
  action: 'pause' | 'resume' | 'cancel' | 'restore'
) {
  const database = await getKnowledgeDatabase();
  if (action === 'pause' || action === 'resume') {
    const staleAfterSeconds =
      positiveIntegerEnvironment('KNOWLEDGE_DOCLING_TIMEOUT_SECONDS', 1_800) +
      300;
    await database.query(
      `UPDATE kb.job_files f
          SET status = 'queued', stage = 'queued', started_at = NULL,
              error = NULL, updated_at = now()
        WHERE f.job_id = $1
          AND f.status = 'running'
          AND EXISTS (
            SELECT 1 FROM kb.ingestion_jobs j
             WHERE j.id = f.job_id
               AND j.heartbeat_at < now() - ($2 * interval '1 second')
          )`,
      [jobId, staleAfterSeconds]
    );
    await database.query(
      `UPDATE kb.ingestion_jobs
          SET stage = 'queued', current_file = NULL, updated_at = now()
        WHERE id = $1
          AND heartbeat_at < now() - ($2 * interval '1 second')
          AND NOT EXISTS (
            SELECT 1 FROM kb.job_files f
             WHERE f.job_id = kb.ingestion_jobs.id AND f.status = 'running'
          )`,
      [jobId, staleAfterSeconds]
    );
  }
  if (action === 'restore') {
    const restored = await database.query<{ id: number; status: JobStatus }>(
      `UPDATE kb.ingestion_jobs
       SET status = 'queued', finished_at = NULL, updated_at = now()
       WHERE id = $1 AND status = 'cancelled'
       RETURNING id, status`,
      [jobId]
    );
    if (!restored.rows[0]) {
      throw new Error('Job not found or is not cancelled.');
    }
    return restored.rows[0];
  }

  const nextStatus =
    action === 'pause'
      ? 'paused'
      : action === 'resume'
        ? 'queued'
        : 'cancelled';
  const result = await database.query<{ id: number; status: JobStatus }>(
    `UPDATE kb.ingestion_jobs
     SET status = $2,
         finished_at = CASE WHEN $2 = 'cancelled' THEN now() ELSE finished_at END,
         updated_at = now()
     WHERE id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')
     RETURNING id, status`,
    [jobId, nextStatus]
  );
  if (!result.rows[0]) throw new Error('Job not found or already finished.');
  return result.rows[0];
}

export async function updateIngestionJobConfiguration(
  jobId: number,
  changes: {
    mode?: IngestionJobOptions['mode'];
    engineId?: number | null;
    technicalReviewEnabled?: boolean;
    enrichmentModel?: string;
    embeddingModel?: string;
  }
) {
  const database = await getKnowledgeDatabase();
  const currentResult = await database.query<{
    status: JobStatus;
    mode: IngestionJobOptions['mode'];
    source_path: string;
    engine_id: number | null;
    technical_review_enabled: boolean;
    enrichment_model: string | null;
    embedding_model: string | null;
    embedding_dimensions: number;
    chunk_target_tokens: number;
    chunk_overlap_tokens: number;
    started_files: number;
    committed_files: number;
  }>(
    `SELECT j.status, j.mode, j.source_path, j.engine_id,
            j.technical_review_enabled,
            j.enrichment_model, j.embedding_model, j.embedding_dimensions,
            j.chunk_target_tokens, j.chunk_overlap_tokens,
            count(f.id) FILTER (
              WHERE f.status <> 'queued' OR f.stage <> 'queued'
            )::integer AS started_files,
            count(f.id) FILTER (
              WHERE f.status IN ('completed', 'skipped', 'failed')
                 OR f.message_count > 0
                 OR f.chunk_count > 0
                 OR f.embedded_chunks > 0
            )::integer AS committed_files
       FROM kb.ingestion_jobs j
       LEFT JOIN kb.job_files f ON f.job_id = j.id
      WHERE j.id = $1
      GROUP BY j.id`,
    [jobId]
  );
  const current = currentResult.rows[0];
  if (!current) throw new Error('Ingestion job not found.');
  if (!['queued', 'paused'].includes(current.status)) {
    throw new Error('Only queued or paused jobs can be reconfigured.');
  }
  if (Number(current.committed_files) > 0) {
    throw new Error(
      'This job already has committed file results. Create a new job to use different processing settings.'
    );
  }

  const config = getKnowledgeConfig();
  const nextEngineId =
    changes.engineId === undefined ? current.engine_id : changes.engineId;
  if (
    nextEngineId !== null &&
    (!Number.isSafeInteger(nextEngineId) || nextEngineId <= 0)
  ) {
    throw new Error('Select a valid knowledge engine.');
  }
  if (nextEngineId !== null) {
    const engine = await database.query<{ id: number }>(
      'SELECT id FROM kb.engines WHERE id = $1',
      [nextEngineId]
    );
    if (!engine.rows[0]) throw new Error('Knowledge engine not found.');
  }
  const options: IngestionJobOptions = {
    sourcePath: current.source_path,
    engineId: nextEngineId,
    mode: changes.mode ?? current.mode,
    enrichmentModel:
      changes.enrichmentModel?.trim() ||
      current.enrichment_model ||
      config.enrichmentModel,
    embeddingModel:
      changes.embeddingModel?.trim() ||
      current.embedding_model ||
      config.embeddingModel,
    embeddingDimensions: Number(current.embedding_dimensions),
    technicalReviewEnabled:
      changes.technicalReviewEnabled ?? current.technical_review_enabled,
    chunkTargetTokens: Number(current.chunk_target_tokens),
    chunkOverlapTokens: Number(current.chunk_overlap_tokens),
  };
  validateJobOptions(options);

  return database.transaction(async (transaction) => {
    if (Number(current.started_files) > 0) {
      // Job lifecycle changes must not erase decisions or release pending content.
      await transaction.query(
        `UPDATE kb.job_files
            SET status = 'queued', stage = 'queued', message_count = 0,
                chunk_count = 0, embedded_chunks = 0, warning_count = 0,
                error = NULL, started_at = NULL, finished_at = NULL,
                updated_at = now()
          WHERE job_id = $1`,
        [jobId]
      );
    }

    const updated = await transaction.query<{
      id: number;
      status: JobStatus;
      mode: IngestionJobOptions['mode'];
      engine_id: number | null;
      technical_review_enabled: boolean;
      enrichment_model: string | null;
      embedding_model: string | null;
    }>(
      `UPDATE kb.ingestion_jobs
          SET mode = $2,
              engine_id = $3,
              technical_review_enabled = $4,
              enrichment_model = $5,
              embedding_model = $6,
              stage = 'queued', current_file = NULL, last_error = NULL,
              processed_files = 0, skipped_files = 0, failed_files = 0,
              total_messages = 0, total_chunks = 0, embedded_chunks = 0,
              started_at = NULL, finished_at = NULL,
              heartbeat_at = now(), updated_at = now()
        WHERE id = $1
        RETURNING id, status, mode, engine_id, technical_review_enabled,
                  enrichment_model, embedding_model`,
      [
        jobId,
        options.mode,
        options.engineId,
        options.technicalReviewEnabled,
        options.mode === 'enriched' ? options.enrichmentModel : null,
        options.mode === 'parse_only' ? null : options.embeddingModel,
      ]
    );
    return updated.rows[0];
  });
}

export async function deleteCancelledIngestionJob(jobId: number) {
  const database = await getKnowledgeDatabase();
  return database.transaction(async (transaction) => {
    const job = await transaction.query<{ id: number }>(
      `SELECT id FROM kb.ingestion_jobs
        WHERE id = $1 AND status = 'cancelled'
        FOR UPDATE`,
      [jobId]
    );
    if (!job.rows[0]) {
      throw new Error('Only a cancelled job can be permanently deleted.');
    }

    // Job lifecycle changes must not erase decisions or release pending content.
    const deleted = await transaction.query<{ id: number }>(
      `DELETE FROM kb.ingestion_jobs WHERE id = $1 RETURNING id`,
      [jobId]
    );
    return { id: deleted.rows[0].id, deleted: true };
  });
}

export async function getKnowledgeOverview(compact = false) {
  const database = await getKnowledgeDatabase();
  const config = getKnowledgeConfig();
  const [
    countsResult,
    jobsResult,
    sourcesResult,
    jobFilesResult,
    enginesResult,
  ] = await Promise.all([
    database.query<{
      sources: number;
      messages: number;
      chunks: number;
      embedded_chunks: number;
      active_jobs: number;
    }>(`SELECT
      (SELECT count(*)::integer FROM kb.sources WHERE status <> 'obsolete') AS sources,
      (SELECT count(*)::integer FROM kb.messages) AS messages,
      (SELECT count(*)::integer FROM kb.chunks) AS chunks,
      (SELECT count(*)::integer FROM kb.chunks WHERE embedding IS NOT NULL) AS embedded_chunks,
      (SELECT count(*)::integer FROM kb.ingestion_jobs
        WHERE status IN ('queued', 'running', 'paused')) AS active_jobs`),
    database.query<Record<string, unknown> & { id: string }>(
      `SELECT j.id::text, j.status, j.stage, j.mode, j.source_path,
              j.engine_id::text, e.name AS engine_name,
              j.technical_review_enabled, j.enrichment_model,
              j.embedding_model, j.total_files, j.processed_files, j.skipped_files,
              j.failed_files, j.total_messages, j.total_chunks, j.embedded_chunks,
              j.current_file, j.last_error, j.chunk_target_tokens,
              j.chunk_overlap_tokens, j.created_at, j.heartbeat_at, j.finished_at,
              coalesce(c.total,0) AS review_count, coalesce(c.pending,0) AS pending_review_count
       FROM kb.ingestion_jobs j
       LEFT JOIN kb.engines e ON e.id = j.engine_id
       LEFT JOIN (
         SELECT m.job_id, count(DISTINCT m.id)::integer AS total,
           (count(DISTINCT m.id) FILTER (WHERE m.status='pending'))::integer AS pending
         FROM (
           SELECT f.job_id,r.id,r.status FROM kb.review_files f JOIN kb.review_items r USING (source_path)
         ) m GROUP BY m.job_id
       ) c ON c.job_id=j.id
       ORDER BY j.created_at DESC, j.id DESC LIMIT 20`
    ),
    database.query<Record<string, unknown> & { id: string }>(
      `SELECT id::text, source_name, source_path, sha256, byte_size, status,
              message_count, chunk_count, warning_count, modified_at, updated_at,
              metadata
       FROM kb.sources ORDER BY updated_at DESC LIMIT 100`
    ),
    database.query<Record<string, unknown> & { job_id: string }>(
      compact
        ? `SELECT f.job_id::text, count(*)::int file_count, sum(byte_size)::bigint file_bytes,
        sum(warning_count)::integer file_warnings,
        bool_and(status='queued' AND message_count=0 AND chunk_count=0 AND embedded_chunks=0) files_editable,
        bool_or(stage<>'queued') files_started,
        (array_agg(error ORDER BY id) FILTER(WHERE error<>''))[1] file_error,
        json_agg(json_build_object('source_name',source_name,'status',status,'stage',stage)
          ORDER BY id) FILTER (WHERE pos<=8) files
        FROM (SELECT f.*, row_number() OVER (PARTITION BY job_id ORDER BY f.id) pos
              FROM kb.job_files f JOIN
              (SELECT id FROM kb.ingestion_jobs ORDER BY created_at DESC,id DESC LIMIT 20) recent
              ON recent.id=f.job_id) f GROUP BY f.job_id`
        : `SELECT f.id::text, f.job_id::text, f.source_name, f.byte_size, f.status, f.stage,
              f.message_count, f.chunk_count, f.embedded_chunks, f.warning_count,
              f.error
       FROM kb.job_files f
       JOIN (
         SELECT id FROM kb.ingestion_jobs ORDER BY created_at DESC,id DESC LIMIT 20
       ) recent ON recent.id = f.job_id
       ORDER BY f.job_id DESC, f.id`
    ),
    database.query<Record<string, unknown>>(
      `SELECT id::text, name, enabled, system_key
         FROM kb.engines ORDER BY (system_key IS NULL), created_at, id`
    ),
  ]);
  const counts = countsResult.rows[0];
  return {
    database: {
      engine:
        process.env.APP_DATABASE_MODE === 'neon'
          ? 'Neon PostgreSQL with pgvector'
          : 'PGlite / PostgreSQL with pgvector',
      path:
        process.env.APP_DATABASE_MODE === 'neon'
          ? 'Hosted workspace'
          : config.databasePath,
      portableTarget:
        process.env.APP_DATABASE_MODE === 'neon'
          ? 'Neon PostgreSQL'
          : 'Supabase PostgreSQL',
      openAIConfigured: hasOpenAIKey(),
    },
    counts: {
      sources: Number(counts.sources),
      messages: Number(counts.messages),
      chunks: Number(counts.chunks),
      embeddedChunks: Number(counts.embedded_chunks),
      activeJobs: Number(counts.active_jobs),
    },
    jobs: jobsResult.rows.map((job) => ({
      ...job,
      ...(compact
        ? {
            files: [],
            file_count: 0,
            file_bytes: 0,
            file_warnings: 0,
            files_editable: true,
            files_started: false,
            ...jobFilesResult.rows.find((file) => file.job_id === job.id),
          }
        : {
            files: jobFilesResult.rows.filter((file) => file.job_id === job.id),
          }),
    })),
    sources: sourcesResult.rows,
    engines: enginesResult.rows,
    defaults: {
      sourcePath: config.defaultSourcePath,
      enrichmentModel: config.enrichmentModel,
      embeddingModel: config.embeddingModel,
      embeddingDimensions: config.embeddingDimensions,
      answerModel: config.answerModel,
    },
  };
}
