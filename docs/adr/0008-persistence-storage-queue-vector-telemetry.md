# 0008 — PostgreSQL, Drizzle, object storage, pg-boss, pgvector and OpenTelemetry

- **Status:** Accepted (object storage deferred by ADR 0013; queue superseded by ADR 0014; see also ADR 0012)
- **Date:** 2026-10-23

## Context

The platform needs relational metadata, an append-heavy ledger, durable async
jobs, initial vector retrieval and observability, run by a small team. Every
extra infrastructure component is an operational cost.

## Decision

| Concern                  | Choice                                                                                                 | Notes                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Database                 | **PostgreSQL** (16+; managed in production)                                                            | Metadata, ledger, audit, jobs, vectors                                                                                      |
| Data access + migrations | **Drizzle ORM + drizzle-kit**                                                                          | TypeScript schema, SQL-close query builder, generated SQL migrations reviewed and committed; native `pgvector` column types |
| Tenant scoping           | Repository layer requiring a trusted scope argument                                                    | RLS is optional defense in depth, only via a future ADR with tests (ADR 0003)                                               |
| Object storage           | _Deferred by ADR 0013 (no original files stored)._ **S3-compatible API** behind a `BlobStore` port     | MinIO locally; tenant/resource-scoped key prefixes; introduced with the first capability that stores files                  |
| Queue / jobs             | _Superseded by ADR 0014:_ tenant-scoped PostgreSQL `jobs` table behind a `JobQueue` port (was pg-boss) | No Redis; transactional enqueue with the DB                                                                                 |
| Vector retrieval         | **pgvector** behind a `VectorStore` port                                                               | Tenant filters applied in the query                                                                                         |
| Logging                  | **pino** structured JSON logs with redaction paths                                                     | Via a Nest logger integration                                                                                               |
| Telemetry                | **OpenTelemetry** SDK (traces, metrics) exported via OTLP                                              | Backend-agnostic                                                                                                            |
| Local dev                | Docker Compose (Postgres + pgvector; MinIO when needed)                                                |                                                                                                                             |

## Alternatives considered

- Prisma — mature, but heavier codegen/runtime and weaker first-class pgvector
  support; raw SQL escapes would undercut typed tenant scoping.
- Kysely — excellent query builder; Drizzle chosen for schema + migrations in
  one tool. Kysely remains the fallback if Drizzle blocks us.
- TypeORM / MikroORM — decorator-heavy entity models with implicit behavior
  that make tenant scoping easier to bypass.
- BullMQ/Redis, SQS, Kafka, Temporal — not needed until the triggers below.
- Dedicated vector DB (Pinecone, Qdrant, Weaviate) — not needed at initial
  scale; the port keeps it swappable.

## Consequences

- PostgreSQL is a critical dependency; backups and connection limits matter
  (see `docs/runbooks/`).
- Drizzle is pre-1.0; pin exact versions and keep migrations as plain SQL so
  they survive a tooling change.

## Revisit when

- **Queue:** sustained job throughput or latency that pg-boss cannot meet, or
  cross-service fan-out → consider SQS/BullMQ. Multi-step durable workflows
  with human waits/compensation → consider Temporal.
- **Vectors:** p95 retrieval latency or index size beyond pgvector
  comfort on the managed instance → dedicated vector DB behind the port.
- **Streaming/events:** multiple consumers of usage events → Kafka/managed
  stream.
- **Database:** ledger volume threatens OLTP performance → partitioning or a
  warehouse export.
