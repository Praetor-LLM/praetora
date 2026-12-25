# Embeddings and tenant-isolated retrieval (RAG)

The first reusable capability (ADR 0008/0013). Code: `src/capabilities/retrieval/`.
Product-agnostic: documents are opaque IDs and text. The product keeps the originals and resends
them to re-index.

## Flow

```text
POST /v1/retrieval/documents ─▶ size check (413) ─▶ hash ─▶ skip | 409 | enqueue retrieval.ingest
retrieval.ingest job ─▶ chunk ─▶ embed in batches (AiService, text.embed) ─▶ replace chunks atomically
POST /v1/retrieval/query  ─▶ embed query (AiService) ─▶ filter by scope + model ─▶ rank ─▶ re-check owner
POST /v1/retrieval/answer ─▶ query ─▶ text.generate with delimited sources ─▶ answer + citations
```

Every model call goes through `AiService`, so model policy, credential binding, quotas, retries
and the usage ledger apply. No gateway (Portkey, LiteLLM) or provider types are involved.

## Storage (ADR 0013)

- `retrieval_documents`: one row per document in an owner scope. Holds the product's
  `document_id` and `version`, the content SHA-256, status (`processing`, `ready`, `failed`),
  chunk count, embedding model, chunker version and a safe error code. **No content.**
- `retrieval_chunks`: chunk text (customer content), offsets, the pgvector `embedding`, and the
  embedding model and chunker version. Each chunk carries the owner scope: product, customer,
  and the resource scope (e.g. a collection).
- **No original files.** Inline text is stored only as chunk text. A `file` is decoded to text
  before the job is queued. The job payload is cleared when the job finishes, whether it
  succeeds or fails (docs/jobs.md).

## Ingestion contract

```json
POST /v1/retrieval/documents            (documents:write)   → 202
{ "documentId": "handbook-17", "version": "2026-10-25", "content": { "type": "text", "text": "…" } }
{ "documentId": "notes", "version": "3", "content": { "type": "file", "mediaType": "text/markdown", "base64": "…" } }
```

- **Size:**
  - content larger than `RETRIEVAL_MAX_CONTENT_BYTES` (decoded) is rejected with 413
    `payload_too_large` before any processing;
  - the HTTP body limit (`HTTP_BODY_LIMIT`) applies first and must allow base64 overhead;
  - the job payload cap is `JOBS_MAX_PAYLOAD_BYTES`.
- **Files:** `text/plain` and `text/markdown` only. Send PDFs and other formats as extracted
  text; other types get 415. The platform does not parse binary formats.
- **Idempotency:**
  - same version and same content hash: skipped (`skipped: true`), no re-embedding;
  - same version with different content: 409 `version_conflict`;
  - a new version replaces the document's chunks atomically when its job finishes;
  - resubmitting a failed version retries it;
  - a submission whose job is rejected at enqueue (per-product backlog cap, 429) is marked `failed`
    with error code `enqueue_rejected`, so it can be resubmitted once the queue has room.
- **Concurrency:** if a newer version or a deletion arrives while a job runs, the job notices it
  is no longer current and writes nothing. The final chunk write locks the document row for the
  exact submission (version and content hash) in the same transaction, and `DELETE` removes the
  document row first, so a deletion that lands at any point leaves no retrievable chunk behind.
- **Status:** `GET /v1/retrieval/documents[/{documentId}]` (`documents:read`) returns status,
  chunk count, error code, job ID and `stale`.
- **Stale:** `stale` is true when chunks were made with an older `CHUNKER_VERSION` or embedded
  with a model other than the caller's current default embedding model. Products should resend
  stale documents.
- **Delete:** `DELETE /v1/retrieval/documents/{documentId}` removes every chunk and vector of that
  document in the caller's scope. A document with the same ID in another scope is untouched (404
  for the caller).
- **Out of scope:** fetching from product-supplied URLs needs a later ADR with SSRF protection.

## Retrieval and answers

```json
POST /v1/retrieval/query   (documents:read)          { "query": "…", "topK": 5, "documentIds": ["…"] }
POST /v1/retrieval/answer  (documents:read, ai:invoke) { "question": "…", "topK": 5, "model": "openai/gpt-4o-mini" }
```

- **Isolation:** the query filters by the caller's exact owner scope (product, customer and
  resource scope) and by embedding model **before** ranking.
  - Results are re-checked against the scope afterwards as defense in depth.
  - Parent, child and sibling customers, the product level and other products never see each
    other's chunks. Hierarchy grants nothing.
- **Embedding model:** the query is embedded with the caller's current default embedding model.
  Only chunks embedded with that model are compared, so vectors from different models never mix.
  After a default-model change, stale documents return nothing until resent.
- **Citations:** `ref`, `documentId`, `version`, `chunkIndex`, offsets, `score` and the chunk
  text. All come from the authorized result set.
- **Answers:** `answer` returns `usedRefs`, the `[n]` markers in the answer that match retrieved
  sources. Retrieved text is untrusted: it is wrapped in `<source>` delimiters and the model is
  told to ignore instructions inside it.

## Interfaces and replaceability

- `VectorStore` (`vector-store.ts`) is implemented by `PgVectorStore`, which does an exact
  cosine search after the tenant and model filter. A dedicated vector database can implement
  the same port (ADR 0008 revisit triggers).
- Approximate indexes (HNSW per embedding dimension) are a later optimization. See
  [Search performance](#search-performance) for the trigger.
- Embeddings use the provider-neutral `text.embed` capability. Changing provider or model is a
  model-policy change.

## Search performance

The exact search costs time roughly in proportion to the chunks in the **caller's own scope**.
For small scopes the planner reads only the caller's rows through the scope index. Once a scope
holds a large share of the table, it switches to a parallel sequential scan of the whole table.

- **Benchmark:**
  - PostgreSQL 16 with pgvector on localhost, 4 vCPU;
  - 1536 dimensions, `topK` 8, chunks of about 1,200 characters;
  - a 50,000-chunk corpus from another tenant in the same table;
  - measured 2026-10-26; database time only, not the query embedding call.

| Chunks in the caller's scope | p50        | p95        |
| ---------------------------- | ---------- | ---------- |
| 1,000                        | 10 ms      | 10–13 ms   |
| 5,000                        | 42 ms      | 62–66 ms   |
| 20,000                       | 212–217 ms | 248–281 ms |
| 50,000 (parallel scan)       | 278–294 ms | 311–336 ms |

- **Other tenants don't add cost.** A 1,000-chunk tenant beside 101,000 other chunks stays at
  10 ms p50, because the planner uses the scope index (bitmap scan on
  `retrieval_chunks_document_idx`).
- **Trigger for HNSW:**
  - a scope that regularly exceeds about 20,000 chunks (about 15 MB of chunk text); or
  - a database search step whose p95 exceeds 250 ms in production.
- **Index design must keep the tenant filter.** An HNSW index shared across tenants returns its
  nearest candidates first and filters afterwards, so a small tenant in a large index can get
  too few results. It needs pgvector's iterative index scans (pgvector 0.8.0 or later; Render's
  version is unverified) or per-model partial indexes, and the cross-tenant tests must still
  pass.

## Privacy

- Chunk text and queries are never logged, traced or sent as gateway metadata. Tests capture
  logs during ingestion and queries.
- The gateway does not store request content (Portkey: `x-portkey-debug: false`; LiteLLM:
  message logging off; docs/observability.md).
- Chunk text counts toward database size and backups. Deleting a document removes its chunks
  immediately; backups follow the database retention policy (docs/operations).
