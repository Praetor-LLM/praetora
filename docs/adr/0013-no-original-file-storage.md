# 0013 — No original-file storage; products remain the source of truth

- **Status:** Accepted
- **Date:** 2026-10-25
- **Relates to:** ADR 0012 (no object storage for now), ADR 0008 (amends the object-storage row)

## Context

ADR 0012 considered Google Cloud Storage for original documents, which brings a
bucket, a service account and a long-lived key file on the host. The first
capability (embeddings and tenant-isolated retrieval) needs only
chunk text and vectors to answer queries and produce citations. Consuming
products already hold the original documents.

## Decision

- **The platform stores no original files.**
- **Per chunk, PostgreSQL stores:**
  - the embedding vector (pgvector);
  - the chunk text;
  - metadata: trusted tenant scope (product tenant, optional customer
    tenant) and resource scope, the product's document ID, document version,
    content hash, position (chunk index and offsets where available), and
    created/updated timestamps.
- **Products hold the originals** and resend them to re-index.

### Ingestion contract

- Products send content **inline**, either extracted text or the file, within
  a configured **size limit**. Oversized requests are rejected (`413`) before
  any processing.
- **Idempotency** comes from the content hash plus the document version. A
  duplicate submission of the same version with the same hash is skipped
  without re-embedding.
- Any raw file carried in a job payload is **deleted once processing
  finishes**, whether it succeeds or ends in a terminal failure. Only chunk
  text, vectors and metadata persist.
- Deleting by the product's document ID removes all of that document's chunks
  within the caller's trusted scope.
- **Fetching a file from a product-supplied signed URL is out of scope.** It
  is optional and needs a later ADR, because it requires SSRF protection:
  allowlisted hosts, no private/link-local addresses, size limits, timeouts,
  and redirect limits.

## Alternatives considered

- Store originals in GCS (ADR 0012): this enables platform-side re-indexing,
  but adds infrastructure, a long-lived key and a second copy of customer
  documents to protect, with no current capability that needs it.
- Store originals in PostgreSQL (bytea/large objects): this bloats the
  database and its backups, and has the same data-duplication concern.

## Consequences

- No GCS bucket, no service account and no key file on the host. Fewer secrets
  and a smaller data-exposure surface.
- Re-indexing (a new embedding model or chunking strategy) requires products
  to resend documents. The platform can mark chunks as stale by model or
  chunker version to drive that.
- Citations reference the product's document ID (plus version and position).
  The product shows the original.
- **Chunk text is customer content in PostgreSQL.** It is tenant-scoped like
  every other row, never logged, and counted in database sizing, backup
  retention and deletion semantics.
- Job payloads may carry extracted text or a raw file. They need a size cap,
  must never appear in logs or traces, and must be cleaned up after
  processing.

## Revisit when

A capability needs the originals, for example OCR re-runs, document previews,
very large files or long-running ingestion that cannot fit an inline request.
Then reintroduce GCS per ADR 0012, possibly as short-lived temporary storage
with a lifecycle-deletion rule.
