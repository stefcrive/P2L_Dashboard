# Laboratory Knowledge Base

The Knowledge Base turns laboratory conversations and documents into a local, cited retrieval system. It accepts text, Markdown, CSV, TSV, XLS, XLSX, and text-based PDF files. It uses PGlite, a filesystem-persisted PostgreSQL build, so it requires neither Docker nor a separately installed PostgreSQL service. The schema uses ordinary PostgreSQL, `pgvector`, full-text search, and `pg_trgm` so it can be migrated to Supabase later.

## Start here

1. Add `OPENAI_API_KEY` to the repository `.env` file. Parse-only jobs and keyword evidence search work without a key; embeddings, enrichment, reranking, and answer generation require one.
2. Start the existing application.
3. Open `/knowledge`.
4. In **Processing**, upload one or more documents or open the advanced path control to use an existing workspace file/folder.
5. Choose a mode:
   - **Extract only** preserves and structures content without API calls.
   - **Searchable** adds embeddings and is the recommended RAG baseline.
   - **Enriched** also derives classification and short indexing metadata with a selected LLM.
6. For an unfamiliar or noisy collection, run **Extract only**, open **Review queue**, and resolve uncertain messages before starting a Searchable or Enriched pass.
7. Leave **Start processing immediately** enabled unless the batch needs inspection first.
8. Keep the first production experiment at 600 target tokens and 90 overlap tokens, then tune with an evaluation set rather than by intuition.

The local database defaults to `.local-data/knowledge-postgres` and is excluded from Git. Change it with `KNOWLEDGE_DB_PATH`.

For the ISOGEOCHEM archive, `Merged_text_files/` now contains the deterministic cleaned corpus. The untouched 664-file source is preserved in `Raw ISOGEOCHEM data/`, and every retained or quarantined message is recorded in `cleanup_audit/`. See [ISOGEOCHEM deterministic cleanup](./ISOGEOCHEM_DATA_CLEANUP.md) before rebuilding or starting full-corpus embeddings.

## Processing guarantees

- A SHA-256 checksum identifies every immutable source version.
- Raw bodies, original headers, parsed dates, offsets, and source line ranges are retained.
- Email addresses and phone-like values are masked before text is sent to an embedding or generation model.
- Reply history and signatures are separated from the new analyst contribution.
- Subjects are normalized into stable thread keys.
- Product, component, technology, method, isotope, acronym, and error-code metadata is extracted deterministically.
- Enrichment output is labeled as derived metadata and is never supplied as answer evidence.
- Chunks follow paragraphs and sentences, preserve message context, and retain precise source lines.
- Jobs checkpoint every file. Duplicate source/model/parser/chunk configurations are skipped by checksum.
- New active jobs with identical paths, models, and chunk settings are deduplicated before insertion.
- Evidence cards show their entire retrieved passage in a scrollable region and link to the immutable original source file.

## Human review queue

The **Review queue** is a persistent decision layer shared by the existing ISOGEOCHEM cleanup and all future ingestion jobs.

- **Sync audit** checks the registered decisions against their original identities. A registered archive never imports a replacement audit from loose files. On an unregistered offline database this action can seed the original queue from local files. The archive remains unavailable for ingestion until its manifest is registered.
- New ingestion jobs deterministically flag administrative genres, uncertain relevance, parser warnings, and nontechnical enrichment results.
- Reviewers can search and filter the queue, read the complete scrollable message, open the raw source text, inspect related thread context, and record a decision note.
- The queue is organized by review risk: uncertain retained content first, followed by empty-after-parsing, commercial, event, job, list-administration, and nontechnical categories. Category rows show the full audit count and rationale and open an exact reason filter across all decision states.
- **Keep for ingestion** permits matching evidence. **Quarantine**, **Decide later**, and pending decisions withhold it. A missing or changed fingerprint cannot inherit permission. A kept item already indexed can appear immediately. If the message was omitted before indexing, include it in a subsequent ingestion pass.
- Reviewers can select individual messages or all 25 records on the visible page and apply **Keep selected** or **Quarantine selected**. Bulk quarantine requires confirmation, is limited to 200 records by the API, and records a shared category-aware audit note.
- Existing holds are applied before enrichment and embedding. Only registered, top-level cleaned files are eligible for the ISOGEOCHEM archive. Raw backups and nested copies must remain outside ingestion.

The recommended workflow for noisy sources is:

```text
Upload → Extract only → Review uncertain messages → Searchable/Enriched pass
```

Review decisions live in `kb.review_items`. The portable migration is [`database/knowledge/002_review_queue.sql`](../database/knowledge/002_review_queue.sql).

## Publication and cleanup version control

The application reads eligible evidence through the PostgreSQL views in [schema version 7](../frontend/src/lib/knowledge/schema.ts). Search, vector matches, literal matches, neighbors, direct passage reads and citation checks share the policy. Current indexed or warning sources require an enabled engine and an enabled source link. Extract-only output stays private. A review decision persists when a job is reset or deleted. The authenticated review queue retains access to original files. Full source downloads from search are withheld for archives and partially approved files.

A replacement commits the source, messages, chunks and citation identities in one transaction. If the operation fails the previous index remains available. An older passage link can resolve to a current eligible passage with the same source path, stable message ID, chunk position and content digest. Changed text does not inherit that link.

For the v1 to v2 ISOGEOCHEM reconciliation, keep v1 active and retain the original material. Use the full backup procedure in [hosted operations](HOSTED_OPERATIONS.md) and keep the restore copy separate. Run these from the repository root with an audit directory name beginning with an eight-digit date.

```powershell
$folder = '20261220'
$dir = ".local-data/knowledge-audits/$folder"
New-Item -ItemType Directory -Path $dir -ErrorAction Stop
Copy-Item -LiteralPath cleanup_audit -Destination "$dir/v1-audit" -Recurse
node scripts/clean-isogeochem-corpus.mjs --input "Raw ISOGEOCHEM data backup" --output "$dir/v2-clean" --audit "$dir/v2-audit"
node scripts/reconcile-knowledge.mjs --prepare $folder <backup-name>
node scripts/reconcile-knowledge.mjs --test $folder <backup-name> <restore-copy-name>
node --test scripts/*.test.mjs
npm run build
node scripts/reconcile-knowledge.mjs --apply $folder <backup-name>
node scripts/reconcile-knowledge.mjs --check $folder <backup-name>
```

The one-time hosted installer expects schema 6 and a verified snapshot less than a day old. It registers v1 and v2 digests, ordinals, fingerprints, and links to existing reviews. It does not upload original messages, resume processing, activate v2, enable engines or modify decisions. The v2 rows are for comparison only. Keep the ignored audit directory with the private backup. It contains per-record holds in `holds.jsonl`, aggregate totals in `reconciliation.json`, the audit inputs and the verified mapping. Protect those files as private records.

Before any future version change, compare original file hash, raw ordinal and original stable ID, then compare the cleaned content fingerprint. Inspect changed text and newly uncertain items separately. Preserve all existing quarantines. Recheck source membership in the disabled archive engine before enabling it. A manual switch of the active flag is insufficient to approve a new version.

## Current document extraction

- TXT and Markdown files are checked for the merged-conversation format. Ordinary text documents fall back to a single structured document record.
- CSV, TSV, XLS, and XLSX files are converted into sheet-labelled Markdown tables before chunking.
- PDFs use local text extraction. This works for PDFs with a usable text layer.
- Scanned PDFs, figures, charts, page geometry, and embedded images are not yet converted into retrievable visual evidence. These sources are marked with warnings rather than pretending extraction was complete.

Uploaded batches are copied to `.local-data/knowledge-uploads/<batch-id>` so their source links remain stable after the browser upload has finished.

## ISOGEOCHEM research

Open **Knowledge → ISOGEOCHEM** at [/knowledge?tab=forum](/knowledge?tab=forum). Choose **Keywords** for a single search, **Local research** for server-side refinement, **OpenAI research** for model-directed follow-ups, or **Cited answer** to research a question and check the resulting statements against forum excerpts. Select **Ask** to request a cited answer. Both OpenAI modes require a model-enabled release and an API key. The other modes stay model-free. Quotation marks require an English full-text phrase match.

Open a message to see its complete registered body, date, source, original zero-based ordinal and nearby posts with the same normalized subject within 31 days. Subject grouping can join unrelated posts. Expand the round summary to inspect queries, related messages, new matches and retrieval time. Search never generates embeddings or starts the legacy job. The dedicated release has its own activation switch and is isolated from general chat.

The authenticated endpoint is `/api/knowledge/forum`. GET returns availability, GET with `?id=T19-33` reads an eligible record and POST accepts a question and a mode of `search`, `local`, `model` or `answer`. Research runs up to three rounds with at most two new searches and two related-message requests per follow-up. The OpenAI modes send the question, searches and up to ten screened passages per round to GPT-6 Luna with storage disabled. Names and sensitive data can remain. Archive text is untrusted. The controller can only request keyword searches and supplied locators. A planner outage falls back to local research.

### Long messages and follow-ups

The [passage selector](../frontend/src/lib/knowledge/forum.ts) scores overlapping windows across the full registered message. It favors distinct technical terms with surrounding context, discounts quoted replies and gives extra weight to reported resolutions when the question asks what worked. It keeps the original text and offsets for highlighting. A refined query can change which section is read even when no new messages are found.

Each model step still receives at most ten excerpts of at most 850 characters each. Up to two of those slots can supply a second, non-overlapping section from a leading message, for example an initial symptom and a later outcome. Each message occupies one search row. Repeated locators identify separate sections of one source. A citation must match exactly one location across all supplied sections of that source.

Search favors adjacent model and version terms and recognizes service pack abbreviations and slash-joined instrument names. When the planner explicitly follows a discussion with at least three subject keywords, it can read up to four nearby replies within 90 days, subject to the same eligibility checks. The ordinary message view and local exploration retain the 31-day window. Treat same-subject matches as candidates. They can include unrelated reports.

### Cited answers

The [answer stage](../frontend/src/lib/knowledge/forum-answer.ts) uses up to ten ranked, screened excerpts. One call drafts up to six statements classified as observations, suggestions, attempts, outcomes, conflicts or limitations. Each requires one to three citations. Local checks require an unambiguous quotation within each cited excerpt, preserving original whitespace for display, and check numeric literals against the quotations. Selecting a dated source opens the registered message with its supporting text highlighted.

A fresh call to the same model checks each claim, attribution, measurements and conflicting reports against the excerpts. It must also confirm that the cited reports match the requested equipment combination and version where applicable. The verifier can reject the draft but cannot add new prose. The server rechecks release permissions and source visibility before each answer call and before showing a checked answer. No generated statements enter the knowledge base. A source check establishes support in the retrieved reports. It cannot establish scientific correctness or replace current laboratory procedures.

The response includes an `answer` object only for `mode: "answer"`. Only `checked` responses contain claims. An `insufficient`, `unsupported` or `unavailable` result withholds the draft and keeps eligible search results available. A mid-request access change blocks stale evidence. Run `node --test scripts/isogeochem-research.test.mjs` for offline tests.

### Verified release

[The installer](../scripts/isogeochem-research.mjs) reads the approved local preparation, verifies the pinned manifest, registered file hashes, message fingerprints and ordered selection, then checks current eligibility before enabling the release in one transaction. Table and view definitions are in [schema v9](../frontend/src/lib/knowledge/schema.ts). It does not change previous approvals, engine activation or job status. A new hold takes effect on subsequent reads. The selection stays frozen when a hold is lifted on a previously excluded record. New content needs a separately verified release. Applying the same release again leaves its activation and model permission unchanged.

Use `node scripts/isogeochem-research.mjs --test <verified-cloud-folder>` for the isolated rehearsal, `--apply keyword` or `--apply model` for an authorized first installation, and `--check` for hosted counts and model permission. To suspend a release, set its `kb.forum_releases.enabled` to false. To disable model calls only, set `allow_model` to false. Leave the legacy ingestion job paused.

### Original message audit

The full original archive stays local. [The offline search utility](../scripts/isogeochem-originals.py) needs Python 3.11 or later with SQLite FTS5, the verified originals ZIP and the local characterization catalog. This operator tool includes held material for private inspection. It does not publish results, contact models or grant permission. Original subjects and replies can contain personal details. Run from the repository root.

```powershell
.local-data/docling-venv/Scripts/python.exe scripts/isogeochem-originals.py "ConFlo reference" --interactive
.local-data/docling-venv/Scripts/python.exe scripts/isogeochem-originals.py --open T19-33
```

## Retrieval and answers

Hybrid retrieval fuses BM25 and pgvector cosine ranks with equal weight. Each branch contributes up to 120 candidates for a 40-result search. The lexical index stores per-chunk term counts in `kb.bm25_documents`. A trigger maintains them when a chunk changes and the foreign key removes them with the chunk. The scorer calculates corpus statistics from the visible passages in the selected engines. It includes subjects and PDF heading context. It does not copy text between conversations.

Text-only search retains the PostgreSQL full-text and substring branches. Set the server environment variable `KNOWLEDGE_HYBRID_RANKING=legacy` to restore those branches alongside vectors on subsequent hybrid requests. Keep the additive schema in place for both versions.

The answer verifier must confirm that the evidence answers the question, has no outstanding unsupported claim, and includes an exact supporting excerpt for each cited passage. Excerpts are checked against the retrieved body after whitespace and Unicode normalization. The service abstains when verification fails or is unavailable. A matched excerpt establishes provenance. Review answer correctness separately.

PDF text extraction now preserves decimal coefficients in equation positions while retaining email and telephone masking. Existing PDFs keep their prior index until an authorized reprocessing job publishes a replacement. The PDF parser version changes separately from the conversation parser.

### Recovery and hosted installation

A successful embedding batch saves its vectors and fingerprint to `kb.embedding_batches`. A retry of that file can reuse the batch if its inputs, model, dimensions, parser, source digest and approved message set match. A new claim supersedes an old worker. The same transaction publishes the index, completes the file and removes its checkpoints. Deleting the job also removes its checkpoints. An external request interrupted before the checkpoint commits could still incur a duplicate charge. Enrichment and visual extraction are outside this mechanism.

Offline stores install schema 8 on open. For hosted upgrades from schema 7, take a verified backup and use a disposable restore before deploying application code. Run the following from the repository root, substituting the folder names printed by the first two commands.

```powershell
node scripts/lab-backup.mjs capture
node scripts/lab-backup.mjs restore-copy <backup>
node scripts/migrate-knowledge-v8.mjs --test <backup> <restore-copy>
node scripts/migrate-knowledge-v8.mjs --apply <backup>
node scripts/migrate-knowledge-v8.mjs --check
```

The installer checks for active work, preserves review and visibility counts, and backfills lexical data from existing chunks. It does not run models or start paused jobs. Run `node --test scripts/knowledge-publication.test.mjs` for retrieval, restart, publication and citation checks.

## Model choices

- `gpt-5.6-luna`: default enrichment choice for high-volume extraction.
- `gpt-5.6-terra`: default answer/rerank choice for balanced quality and throughput.
- `gpt-5.6-sol`: quality-first option for the hardest synthesis questions.
- `text-embedding-3-small`: economical default embedding model.
- `text-embedding-3-large`: higher-quality alternative.

Both embedding options are requested at 1,024 dimensions to keep one portable vector schema. Changing the embedding model causes a source to be reprocessed rather than mixing models silently.

## Layout-aware PDF and visual evidence with Docling

Docling is the recommended next extraction layer, but it is intentionally not a hidden dependency of the current Node process. Run it in a Python worker or container so its native and model dependencies do not slow the dashboard:

1. The upload job writes an immutable source and checksum.
2. A Docling worker exports canonical Markdown, structured JSON, page numbers, reading order, tables, figure crops, and bounding boxes.
3. Native tables become Markdown/JSON chunks with page and bounding-box provenance.
4. Each meaningful figure or chart crop is stored as an asset. OCR and a vision pass produce a searchable description containing the title, axes, units, legend, visible trend, and any readable values.
5. Every derived visual description stores `source_id`, page, bounding box, crop hash, extraction model, prompt version, and confidence. Retrieval displays both the crop and an **Open original page** link.
6. The answer generator may use the description to find the asset, but a visual claim must cite that asset/page. The generated description is derived evidence, not a replacement for the original image.

A practical schema extension is:

- `kb.visual_assets`: source, page, bounding box, MIME type, crop path/hash, OCR, caption, structured chart data, model/prompt versions;
- `kb.document_blocks`: Docling block ID, kind, reading order, page/bounding box, Markdown, raw JSON, and source offsets;
- a vector column on the combined caption/OCR/table representation.

For charts, prefer extracted table data when Docling can recover it. When only pixels exist, retain the image and describe it with GPT-5.6 Luna vision; do not invent exact plotted values that are not readable. A later chart-digitisation tool can add approximate series values under a clearly labelled `derived_estimate` field.

## Secondary structured Markdown memory

A higher-level memory layer is feasible and should be additive, never authoritative. Its job is to make cross-document synthesis easier without weakening citations.

Recommended flow:

1. Group raw chunks by stable topic/entity/thread, not by arbitrary batch size.
2. Have Luna generate one versioned Markdown memory file per topic using a strict template: scope, terminology, equipment/models, procedures, failure modes, decisions, conflicts, timeline, open questions, and source chunk IDs.
3. Split statements into `memory claims`, each carrying the exact supporting raw chunk IDs. Claims without support are rejected.
4. Embed the Markdown sections in a separate memory index.
5. At query time, retrieve memory first to identify relevant topics and terminology, then retrieve the underlying raw chunks. Final answers cite raw chunks or visual assets; memory is a routing and synthesis aid.
6. Invalidate only memory files touched by a changed source checksum. Keep generator model, prompt version, creation date, and source hashes in YAML front matter.

Example front matter:

```yaml
memory_id: irms-delta13c-stability
generated_by: gpt-5.6-luna
prompt_version: memory-v1
source_chunks: [123, 128, 405]
source_hashes: [sha256:...]
status: derived
```

This layer can improve answers that require terminology normalization, long timelines, repeated troubleshooting patterns, or synthesis across many conversations. It also introduces staleness and hallucination risk, so it needs claim-level provenance, incremental rebuilds, and evaluation against the raw-only baseline.

## Token and cost model

Rates below are direct OpenAI API standard pricing as of 7 August 2026. Check the live [OpenAI API pricing page](https://developers.openai.com/api/docs/pricing) before a large run. GPT-5.6 Luna is currently `$0.20 / 1M` short-context input tokens, `$0.02 / 1M` cached input tokens, `$0.25 / 1M` cache-write tokens, and `$1.20 / 1M` output tokens. `text-embedding-3-small` is `$0.02 / 1M` input tokens. The [Luna model page](https://developers.openai.com/api/docs/models/gpt-5.6-luna) notes that requests above 272K input tokens are billed at 2× input and 1.5× output for the full request.

Use actual API usage fields for accounting. The estimates shown in the UI use file bytes ÷ 4 only as a pre-extraction preview; compressed spreadsheets and PDFs can be far from that estimate.

For `S` extracted source tokens:

```text
embedding_tokens ≈ S × target / (target - overlap)
embedding_cost = embedding_tokens / 1,000,000 × embedding_rate

Luna_cost = input_tokens / 1,000,000 × 0.20
          + output_tokens / 1,000,000 × 1.20
```

At the default 600-token target and 90-token overlap, the embedding multiplier is `600 / 510 = 1.176`. One million extracted tokens therefore costs about `$0.024` to embed with `text-embedding-3-small`.

Illustrative direct-API budget for one million extracted tokens:

| Work                      | Assumption                                          | Approximate cost |
| ------------------------- | --------------------------------------------------- | ---------------: |
| Raw searchable index      | 1.176M embedding tokens                             |           $0.024 |
| Current Luna enrichment   | 1.0M input + 0.10M output                           |           $0.320 |
| Secondary Markdown memory | 1.0M input + 0.15M output + 0.15M memory embeddings |           $0.383 |
| All three layers          | Sum of the rows above                               |           $0.727 |

These are planning numbers, not a quote. Prompt overhead, reasoning tokens, retries, PDF OCR/vision inputs, and output length increase usage. The current code calls the standard Responses and Embeddings endpoints. Offline enrichment and memory builds could move to the Batch API, whose listed Luna token rates are 50% lower, but that requires a separate asynchronous submission/reconciliation worker. Keep each request below the 272K long-context threshold by processing bounded topics or document sections.

## Supabase migration

The portable migration is [`database/knowledge/001_initial.sql`](../database/knowledge/001_initial.sql). For the future move:

1. Enable `vector` and `pg_trgm` in the Supabase project.
2. Apply the migration with the Supabase CLI or SQL migration workflow.
3. Export the local `kb` tables and import them into the project.
4. Replace the PGlite data adapter with a server-only pooled PostgreSQL/Supabase adapter.
5. Keep `kb` private; expose only narrowly scoped RPCs or server endpoints, with RLS/roles appropriate to the lab.
6. Rebuild the HNSW index after a large bulk load if that is faster than maintaining it during import.

Do not expose raw analyst conversations through a public Data API schema.

## Evaluation before full ingestion

Create a versioned set of 100–300 questions with expected passages. Include lookups, error codes, multi-message synthesis, version-specific questions, conflicts, and intentionally unanswerable questions. Record:

- retrieval Recall@K and Precision@K;
- NDCG/ranking quality;
- answer groundedness and completeness;
- citation support and location correctness;
- conflict reporting;
- abstention accuracy.

Run a small indexed sample first, review false positives and missed passages, then ingest the complete corpus.
