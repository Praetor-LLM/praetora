# Durable jobs and the worker

Long-running work runs outside the HTTP request lifecycle (ADR 0014). Code:
`src/jobs/`, `src/worker.ts`.

## Model

Jobs are rows in the tenant-scoped `jobs` table:

| Column                                                | Meaning                                                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| owner scope                                           | The enqueuer's trusted product/customer/resource scope                                                             |
| `type`                                                | Handler type, e.g. `retrieval.ingest`                                                                              |
| `status`                                              | `queued` → `running` → `succeeded` \| `failed` \| `cancelled` (or back to `queued` for a retry)                    |
| `payload`, `payload_bytes`                            | Input. May carry customer content (ADR 0013). **Cleared on every terminal state** (a check constraint enforces it) |
| `result`                                              | Small, safe result (counts, IDs), never content                                                                    |
| `error_code`                                          | Safe failure code shown to the owner                                                                               |
| `attempts`, `max_attempts`, `timeout_ms`, `run_after` | Retry and backoff state                                                                                            |
| `idempotency_key`                                     | Unique per (owner scope, type)                                                                                     |
| `context_ref`                                         | Trusted context reference (API key ID, tenant claims, scopes); no secrets                                          |
| `cancel_requested`, `locked_by`, `locked_until`       | Cancellation and lease                                                                                             |

## Lifecycle

1. **Enqueue.** A capability service authorizes the business action, then calls
   `JobQueue.enqueue(ctx, {type, payload, idempotencyKey?, maxAttempts?, timeoutMs?})`.
   - The payload is capped by `JOBS_MAX_PAYLOAD_BYTES`; larger payloads are rejected with 413
     `payload_too_large` before anything is stored.
   - A repeated idempotency key returns the existing job and queues nothing.
   - Queued jobs are capped **per product** (`JOBS_MAX_QUEUED_PER_PRODUCT` jobs and
     `JOBS_MAX_QUEUED_BYTES_PER_PRODUCT` of payload): past either, enqueue fails with 429
     `job_backlog_exceeded` and a `Retry-After`. The check is advisory under concurrent enqueues.
2. **Claim.** A worker takes a due job with `FOR UPDATE SKIP LOCKED` and leases it for
   `timeout_ms + 30 s`. Selection is fair across products: the product with the fewest running
   jobs goes first, then the product served least recently, then the oldest due job. One product's
   backlog therefore cannot starve another's, and an idle worker still takes any due job.
3. **Execute.**
   - The worker rehydrates the enqueuer's context with `TrustedContextRehydrator`. A revoked
     key, a suspended tenant or a changed claim fails the job terminally
     (`context_rejected:<reason>`).
   - Tenant fields inside the payload are never used for authorization.
   - The handler validates its payload and runs with an `AbortSignal` that fires on
     `timeout_ms` or on cancellation (polled every second).
4. **Finish.**
   - Success: `succeeded` with the result.
   - A retryable failure (`JobError(code, true)`, a retryable `AiError`, or a timeout) with
     attempts left goes back to `queued` with exponential backoff (1 s, 2 s, 4 s … capped at
     5 min).
   - Anything else is `failed` with a safe code. Unexpected exceptions become `handler_error`;
     their messages are not stored.
5. **Reclaim.** A lease that expired (worker crash or hang) is requeued, or failed with
   `lease_expired` when out of attempts.

Execution is at least once. Handlers make side effects idempotent: for example, ingestion
replaces a document version's chunks.

## API

| Method and path             | Scope         | Result                                                                                                                                                                                               |
| --------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/jobs?limit&before` | `jobs:read`   | Jobs in the caller's exact scope                                                                                                                                                                     |
| `GET /v1/jobs/{id}`         | `jobs:read`   | Status, attempts, safe error code, result. Never the payload                                                                                                                                         |
| `POST /v1/jobs/{id}/cancel` | `jobs:manage` | Queued jobs cancel immediately (payload deleted); running jobs are signalled. A cancelled job never returns to the queue: lease expiry and retries finish it as `cancelled` with the payload deleted |

Another product, customer, parent, child or product-level caller gets 404. Jobs are created by
capabilities (e.g. `POST /v1/retrieval/documents`), not by a generic endpoint.

## Running the worker

```bash
pnpm build
pnpm start:worker            # node dist/worker.js
```

- **Configuration:** the same environment as the API, plus `JOBS_WORKER_CONCURRENCY` (default 2) and `JOBS_POLL_INTERVAL_MS` (default 1000).
- **Shutdown:** SIGTERM stops claiming and waits for running jobs (Nest shutdown hooks). A job
  still running when the process is killed is reclaimed after its lease.
- **Local development:** run `pnpm start:dev` and `pnpm start:worker` side by side against the
  docker-compose Postgres. Or set `JOBS_RUN_IN_API=true` to run the worker inside the API
  process (also an option for a single-service deployment).
- **Render:** a separate Background Worker service with start command `node dist/worker.js`
  (docs/operations).

## Observability

- **Logs:** job ID, type, attempt, payload size, status and duration. Never payloads.
- **Spans:** `job.run` with `job.id`, `job.type`, `job.attempt`, `job.state`.
- **Metrics:** `jobs.completed` and `jobs.duration` by type and outcome; `jobs.queue.depth` and
  `jobs.queue.oldest_age` gauges, in the worker.

## When to adopt Temporal or another orchestrator

Stay on the job table until at least one of these is true (ADR 0008/0014):

- a workflow spans several durable steps that must resume after failure with their own state
  (not just "retry the job");
- a step waits for a human approval or an external event for hours or days;
- failures need compensating actions across services (sagas);
- execution is long-lived (hours) with heartbeats and progress queries;
- sustained throughput or latency exceeds what PostgreSQL row locking handles.
