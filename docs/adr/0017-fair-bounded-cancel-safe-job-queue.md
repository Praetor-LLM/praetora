# 0017 — Fair, bounded and cancel-safe shared job queue

- **Status:** Accepted (refines ADR 0014; upholds ADR 0013)
- **Date:** 2026-11-03

## Context

ADR 0014 put all products' jobs in one table served by one small worker pool, claimed with
`FOR UPDATE SKIP LOCKED`. Two gaps, both reproduced locally with dummy tenants in a sandbox
(2026-10-28):

- **No fairness or admission control.** `claim` took the globally oldest due job and `enqueue`
  checked only each payload's size. A product that submitted 8 documents before another product
  submitted 1 had its backlog processed first (the other job was claimed 9th of 9). An ingest job can
  hold a worker slot for 600 s (3 attempts), `render.yaml` declares one worker, and
  `JOBS_WORKER_CONCURRENCY` defaults to 2. Each queued ingest also keeps up to 700 KB of document text
  in `jobs.payload`.
- **Cancellation could strand content.** Cancelling a running job only sets `cancel_requested`. If the
  lease then expired, or a retryable failure landed before the 1 s cancel poll, the job went back to
  `queued`. `claim` skips cancel-requested rows, so it never ran again and its payload stayed in the
  table, even after the document was deleted. ADR 0013 requires payloads to be deleted when processing
  ends.

## Decision

- **Claim order is fair across products.** Among due jobs, the job whose product has the fewest running
  jobs goes first, then the product started least recently (within the last hour), then the oldest due
  job. It is work-conserving: an idle worker still takes any due job. The fairness unit is the
  **product tenant**; customers within a product share the product's turn.
- **Admission control per product.** Queued jobs and queued payload bytes are capped
  (`JOBS_MAX_QUEUED_PER_PRODUCT`, default 1000; `JOBS_MAX_QUEUED_BYTES_PER_PRODUCT`, default 256 MiB).
  Past either, enqueue fails with 429 `job_backlog_exceeded` and `Retry-After`. The check runs before
  the insert and is advisory under concurrent enqueues.
- **Cancellation always wins.** A job with a cancel request never returns to `queued`: lease reclaim and
  retry finish it as `cancelled` with the payload cleared, and reclaim also finishes rows stranded
  `queued` with a cancel request.
- **A capability must not leave its own record `processing` when its job is rejected.** Retrieval marks
  the document `failed` (`enqueue_rejected`), so it can be resubmitted.

## Alternatives considered

- Hard per-product running cap: leaves workers idle when only one product has work.
- Weighted fair queuing or a queue per product: more machinery and state than the current scale needs.
- Rate limiting at the HTTP edge: none exists, and it would not bound stored payloads.
- Replace the queue (pg-boss, SQS, BullMQ): excluded by ADR 0014 until its triggers.

## Consequences

- A product's jobs already running still hold their slots until they finish, so another product's wait
  is **bounded by a slot's runtime, not removed**. Customers within one product are not isolated from
  each other.
- `claim` now aggregates running jobs and recent starts per product on every claim. The aggregate is
  limited to running jobs and starts in the last hour, but **nothing yet purges finished jobs** (no
  retention exists today) and its cost is **not measured at scale**.
- The caps are config defaults chosen without load data. Operators may need to tune them.
- Tests: `test/jobs-lifecycle.e2e-spec.ts` (alternation, overlap, cancel paths, stranded sweep) and
  `test/jobs-backlog-cap.e2e-spec.ts` (429, other products unaffected, recovery, document failed then
  resubmitted).

## Revisit when

- Claim latency grows with table size: add an index on `(product_tenant_id, status, started_at)` or keep
  per-product counters, and add a retention policy for finished jobs.
- Fairness is needed per customer, or jobs need priority classes.
- ADR 0014's throughput triggers fire and the queue moves behind the same port.
