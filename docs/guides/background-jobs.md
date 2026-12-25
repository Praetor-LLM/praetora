# Background jobs

Long-running work, such as document ingestion, runs as a **durable job** outside the HTTP
request. Jobs are stored in PostgreSQL and run by the worker process. You don't create jobs
directly; capabilities create them and return a `jobId`.

**Scopes:** `jobs:read` to list and view, `jobs:manage` to cancel.

## Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: worker claims it
    running --> succeeded
    running --> queued: retryable failure, attempts left
    running --> failed
    queued --> cancelled: cancel
    running --> cancelled: cancel
    succeeded --> [*]
    failed --> [*]
    cancelled --> [*]
```

- **At least once.** If a worker crashes, its lease expires and the job is retried. Handlers are
  written to be safe to repeat.
- **Retries** use exponential backoff (1 s, 2 s, 4 s, … up to 5 minutes) for temporary failures.
- **Re-authorized at run time.** The job runs with the context that created it, validated again:
  a revoked API key, a suspended customer or a user who lost access stops it with
  `context_rejected:<reason>`.
- **No content left behind.** The job's input is deleted when it finishes, whatever the outcome.

## Track a job

```bash
GET /v1/jobs/e943d4e5-f10a-4c92-81c6-205266c5e4b0
```

```json
{
  "id": "e943d4e5-f10a-4c92-81c6-205266c5e4b0",
  "type": "retrieval.ingest",
  "status": "succeeded",
  "attempts": 1,
  "maxAttempts": 3,
  "errorCode": null,
  "result": { "chunks": 1, "embeddingModel": "openai/text-embedding-3-small" },
  "cancelRequested": false,
  "payloadBytes": 187,
  "customerTenantId": "globex",
  "createdAt": "2026-12-10T16:22:38.779Z",
  "startedAt": "2026-12-10T16:22:39.552Z",
  "finishedAt": "2026-12-10T16:22:39.586Z"
}
```

`GET /v1/jobs?limit=50&before=<ISO time>` lists jobs in your scope, newest first.

## Cancel a job

```bash
POST /v1/jobs/{id}/cancel
```

A queued job is cancelled at once. A running job is signalled and stops at its next check
(within about a second). A cancelled job never goes back to the queue.

## Fairness and limits

- Workers pick work fairly across products, so one product's backlog can't starve another's.
- Each product can have at most `JOBS_MAX_QUEUED_PER_PRODUCT` (1,000) queued jobs and
  `JOBS_MAX_QUEUED_BYTES_PER_PRODUCT` (256 MiB) of queued input. Past either, new work gets
  `429 job_backlog_exceeded` with `Retry-After`.
- A single job's input is capped at `JOBS_MAX_PAYLOAD_BYTES` (10 MiB) → `413 payload_too_large`.

## Running workers

```bash
pnpm start:worker         # node dist/worker.js
```

| Setting                   | Default | Purpose                                               |
| ------------------------- | ------- | ----------------------------------------------------- |
| `JOBS_WORKER_CONCURRENCY` | 2       | Jobs run in parallel per worker process               |
| `JOBS_POLL_INTERVAL_MS`   | 1000    | How often an idle worker looks for work               |
| `JOBS_RUN_IN_API`         | false   | Run the worker inside the API (single-process setups) |

Run more worker processes to scale. On `SIGTERM` a worker stops claiming and finishes its running
jobs.

## Learn more

- [Jobs internals](../jobs.md) and the [stuck jobs runbook](../runbooks/stuck-jobs.md)
