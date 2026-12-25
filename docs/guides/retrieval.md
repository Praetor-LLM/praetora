# Retrieval (RAG)

Index your documents, search them by meaning, and answer questions with citations. Documents,
chunks and vectors are isolated per product, customer and resource scope.

**Scopes:** `documents:write` to ingest and delete, `documents:read` to list and search, plus
`ai:invoke` for answers.

## How it works

```mermaid
flowchart LR
    D["POST /v1/retrieval/documents"] --> J["Ingestion job<br/>(worker)"]
    J --> C["Chunk"] --> E["Embed"] --> V[("Chunks + vectors<br/>in your scope")]
    Q["POST /v1/retrieval/query"] --> EQ["Embed query"] --> S["Search your scope only"] --> V
    A["POST /v1/retrieval/answer"] --> S
    S --> G["Generate answer<br/>with citations"]
```

Every model call (embedding and generation) goes through the same path as
[AI invocation](ai-invocation.md), so model policy, BYOK credentials, quotas, retries and the
usage ledger all apply.

> [!NOTE]
> Ingestion runs as a [background job](background-jobs.md). Run the worker, or set
> `JOBS_RUN_IN_API=true`.

## 1. Ingest a document

```bash
curl -s -X POST https://praetor.example.com/v1/retrieval/documents \
  -H "Authorization: Bearer $PRAETOR_API_KEY" -H "x-customer-tenant-id: globex" \
  -H "Content-Type: application/json" \
  -d '{
    "documentId": "refund-policy",
    "version": "1",
    "content": { "type": "text", "text": "Refunds are processed within 14 days of the request." }
  }'
```

```json
{ "documentId": "refund-policy", "version": "1", "status": "processing", "skipped": false, "jobId": "e943d4e5-…" }
```

You choose `documentId` and `version`. The platform keeps chunk text and vectors, never the
original file, so keep your originals and resend them to re-index.

To upload a Markdown or plain-text file, send it base64-encoded:

```json
{ "documentId": "notes", "version": "3", "content": { "type": "file", "mediaType": "text/markdown", "base64": "…" } }
```

Only `text/plain` and `text/markdown` are accepted (others get `415`). Extract text from PDFs and
other formats before sending.

### Versions and idempotency

| You send                                | Result                                           |
| --------------------------------------- | ------------------------------------------------ |
| The same version with the same content  | Skipped (`"skipped": true`), nothing re-embedded |
| The same version with different content | `409 version_conflict`                           |
| A new version                           | Replaces the document's chunks when it finishes  |
| A version that previously failed        | Retried                                          |

## 2. Check status

```bash
GET /v1/retrieval/documents/refund-policy
```

```json
{
  "documentId": "refund-policy",
  "version": "1",
  "status": "ready",
  "chunkCount": 1,
  "embeddingModel": "openai/text-embedding-3-small",
  "chunkerVersion": "chars-1200-200.v1",
  "stale": false,
  "errorCode": null,
  "jobId": "e943d4e5-…"
}
```

`status` is `processing`, `ready` or `failed`. `stale: true` means the document was embedded with
an older chunker or a different embedding model than the caller's current default: resend it.
`GET /v1/retrieval/documents` lists all documents in your scope.

## 3. Search

```json
POST /v1/retrieval/query
{ "query": "How long do refunds take?", "topK": 5, "documentIds": ["refund-policy"] }
```

```json
{
  "embeddingModel": "openai/text-embedding-3-small",
  "chunks": [
    {
      "ref": 1,
      "documentId": "refund-policy",
      "version": "1",
      "chunkIndex": 0,
      "startOffset": 0,
      "endOffset": 52,
      "score": 0.091768,
      "text": "Refunds are processed within 14 days of the request."
    }
  ]
}
```

`documentIds` is optional and narrows the search.

## 4. Answer with citations

```json
POST /v1/retrieval/answer
{ "question": "How long do refunds take?", "topK": 5, "model": "openai/gpt-4o-mini" }
```

The response contains `answer`, the `model` used, the `citations` (the retrieved chunks), and
`usedRefs`: the `[n]` markers in the answer that point to citations. Retrieved text is treated as
untrusted: it is delimited in the prompt and the model is told to ignore instructions inside it.

## Delete a document

```bash
DELETE /v1/retrieval/documents/refund-policy
```

Removes every chunk and vector of that document in your scope, immediately. A document with the
same ID in another scope is untouched.

## Isolation

Searches filter by the caller's exact scope (product, customer and resource) **before** ranking,
and results are re-checked afterwards. Parent, child and sibling customers never see each other's
chunks. Use resource scopes (`x-resource-type: collection`, `x-resource-id: c-42`) to keep
collections apart inside one customer.

## Limits

| Limit                      | Default                                                    |
| -------------------------- | ---------------------------------------------------------- |
| Document content (decoded) | `RETRIEVAL_MAX_CONTENT_BYTES`, 700,000 bytes → 413         |
| HTTP body                  | `HTTP_BODY_LIMIT`; allow about 1.4× for base64             |
| Job payload                | `JOBS_MAX_PAYLOAD_BYTES`, 10 MiB                           |
| Search latency             | About 10 ms for 1,000 chunks in a scope, 210 ms for 20,000 |

## Learn more

- [Retrieval internals](../retrieval.md): storage, concurrency and search benchmarks
