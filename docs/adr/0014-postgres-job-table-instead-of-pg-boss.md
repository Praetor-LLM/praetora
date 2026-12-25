# 0014 — Tenant-scoped PostgreSQL job table instead of pg-boss

- **Status:** Accepted (supersedes the "Queue / jobs" row of ADR 0008; fairness and admission control refined by 0017)
- **Date:** 2026-10-25

## Context

ADR 0008 chose pg-boss behind a `JobQueue` port: PostgreSQL-backed, no Redis. Implementing
it surfaced three conflicts with existing binding decisions:

- **Least privilege (docs/persistence.md):** the runtime role has DML only. pg-boss creates and
  migrates its own `pgboss` schema at startup. That needs the owner role at runtime, or a
  separate install step plus grants on a schema drizzle-kit does not manage.
- **Tenant isolation (ADR 0003):** job status, results and cancellation are tenant-owned data.
  They must carry the owner-scope columns, foreign keys and exact-scope queries that every other
  table has. pg-boss's tables are generic, so we would need a second, tenant-scoped job table
  anyway and would have to keep the two consistent.
- **Tests:** every tenant-isolation test runs on PGlite with the real migrations. pg-boss needs
  its own pg pool and schema management.

The capability we need is small: a durable queue, at-least-once execution with leases, retries
with backoff, cancellation, idempotent enqueue, and safe status reads.

## Decision

- Jobs live in a drizzle-managed, tenant-scoped `jobs` table (migration-reviewed like every
  other table).
- Workers claim with `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED LIMIT 1)` and hold a
  lease (`locked_until`). Expired leases are reclaimed, so a crashed worker's job is retried or
  failed terminally.
- The `JobQueue` port stays. pg-boss, SQS or another queue can replace the implementation
  without touching callers.
- Enqueue persists a trusted context reference. Execution rehydrates and re-authorizes it with
  `TrustedContextRehydrator`.
- No new dependency and no new infrastructure.

## Alternatives considered

- pg-boss with a privileged install step and grants: workable, but adds a second schema outside
  our migrations, still needs a tenant-scoped status table, and does not run on PGlite in tests.
- BullMQ/Redis, SQS, Temporal: new infrastructure (excluded by ADR 0008 until its triggers).

## Consequences

- We own a small amount of queue code: claim, lease, retry and reclaim. It is covered by tests
  against real migrations.
- Throughput is bounded by PostgreSQL row locking. That is fine at the initial scale, and the
  revisit triggers below apply.

## Revisit when

- Sustained job throughput or latency that the table cannot meet (ADR 0008 queue triggers):
  move behind the same port to pg-boss with a managed install, SQS, or BullMQ.
- Multi-step durable workflows with human waits or compensation: consider Temporal
  (docs/jobs.md lists the criteria).
