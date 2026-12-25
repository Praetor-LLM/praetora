# 0023 — Data plane isolated behind a snapshot contract; Go router deferred

- **Status:** Proposed
- **Date:** 2026-12-10

## Context

`/v1/ai/*` is the platform's hot path: every product request passes through it and its latency
adds directly to the provider's. A later rewrite in Go should
stay small: one module replaced behind fixed contracts, not a migration of the whole platform.

Before this decision the live path was spread across the monolith. `AiService` called the
`ModelRouter` (model policy, credential binding), the prompt repository, `QuotaService` and
`UsageService` directly. Each request walked tenant hierarchy and policy tables, ran several
queries, and made synchronous ledger writes: an `in_progress` row, one row per attempt, then a
completion update. Nothing stopped the path from importing any management module.

Unverified at the time of writing: production latency of the old path, ingress behaviour
for long-lived SSE responses, and the cost of streams at scale. The decision does not depend on
them; the trigger below does.

## Decision

**1. The live path is its own module.** `src/data-plane/` holds `/v1/ai/invoke` and
`/v1/ai/stream` (controller, engine, ports, adapters). It depends on exactly three ports
(`src/data-plane/core/ports.ts`):

- `PolicySnapshotReader`: key → tenant, scopes, allowances; scope → models, credentials, quotas,
  payers, prompts.
- `GatewayClient`: calls Portkey (or the fake).
- `UsageLedger`: enqueue records, read counters, claim idempotency keys.

An ESLint rule (`praetor/data-plane-boundary`, `eslint.config.mjs`) fails the build if any file in
`src/data-plane/**` imports anything except:

- its own code;
- the public AI contracts;
- the shared primitives in `src/common` (tenancy primitives, API key format, tenant claims);
- telemetry;
- outside `core/` and `contracts/` only: the gateway, database, config and HTTP infrastructure.

`core/` and `contracts/` stay framework-free.

**2. Decisions are data.** The control plane compiles each product's rules into resolved documents
in `policy_snapshots`: one per API key and one per product or customer scope. The rules compiled
are key allowances, customer model-policy narrowing, credential fallback, quotas, payers and prompt
templates. The data plane only applies them: no hierarchy walking, no joins.

The format is versioned (`snapshotVersion`, currently 1) and documented in
`docs/contracts/policy-snapshots.md`. Readers reject unknown versions (fail closed).

Triggers on the source tables mark a product dirty, set its snapshots `stale` and `NOTIFY`. The
compiler rebuilds the product in one repeatable-read transaction. Control-plane requests that
change configuration drain the compiler before responding (read-your-writes).

**3. Caching Go can copy.** Snapshots are cached in memory with a short TTL (30 s by default) and
evicted on Postgres `LISTEN`/`NOTIFY` (`praetor_config_changed`, `praetor_snapshots`). If the
listener connection is lost, the whole cache is dropped. A stale or missing-while-dirty snapshot
is waited for briefly (2 s), then answered with `503 service_unavailable` (retryable). No Redis.

**4. Usage is write-only and asynchronous.** The engine emits one `UsageRecord` per finished
request (`USAGE_RECORD_VERSION` 1, `docs/contracts/usage-ledger.md`). A batched writer appends it
to `ai_requests` + `ai_attempts` and adds it to `usage_counters`, off the request path. Insertion
is idempotent by request ID.

The ledger is append-only: a trigger rejects updates. Billing, reports, quota views and the
credential-rejection follower only read it.

Admission makes the only synchronous writes, and only when they apply: a concurrency lease
(`ai_inflight_leases`) when the scope has a `maxConcurrent` limit, and the idempotency claim
(`ai_idempotency_keys`) when the request sends a key. Both go in one short transaction.

**Concurrency limits are one shared count in Postgres.** Each running request in a limited scope
holds a lease row (request ID, product, customer, start, expiry).

- Admission takes `pg_advisory_xact_lock` on each limited level (product, then customer), counts
  the level's live leases and inserts one if under the limit; otherwise `429 ai_quota_exceeded`.
  The lock stops two processes from taking the last slot together.
- The lease is deleted when the request ends: success, failure, timeout or client disconnect,
  before the response is returned.
- A lease expires at the request's deadline plus a grace period (`DATA_PLANE_LEASE_GRACE_MS`,
  5 s), capped at `DATA_PLANE_LEASE_TTL_MS` (60 s) from the last renewal. Requests that run longer
  than the cap, such as long streams, renew every half cap. Expired leases do not count, so a
  crashed process frees its slots within the cap plus grace. Expiry uses the database clock.
- Scopes without a limit skip all of this. Limited scopes pay about 1–3 ms (measured: admit plus
  release, 1.3 ms p50 and 3.9 ms p99 against a local Postgres).
- `GET /v1/quotas` reports `concurrent` as the count of live leases.

**5. The public contract is pinned.**

- `docs/contracts/openapi.json` is generated from the request validators, error tables, tenant
  headers and stream event types, and a test fails when it drifts. It covers the streaming event
  format, error codes, `x-*` headers and the `prt_` key format.
- `test/contract/` is a black-box HTTP suite that validates every response against that document.
  It covers:
  - success;
  - validation errors;
  - quota errors;
  - cross-product, cross-customer and cross-resource denial;
  - revoked, expired and other-environment keys;
  - suspended customers and products.

**6. Language-neutral primitives.**

- Keys are `prt_<env>_<24 hex>_<64 hex>`, verified by SHA-256 (hex) with a constant-time compare
  (`src/common/api-key-format.ts`).
- There is one error envelope, `{ error: { code, message, correlationId, retryable?,
retryAfterMs?, details? } }`, and one correlation header, `x-request-id`.
- Structured-output validation (Ajv, ADR 0018) runs as its own step after the gateway call.

**7. Measure.** Every data-plane request records these stages:

- `auth`;
- `snapshot`;
- `quota`;
- `gateway`;
- `backoff`;
- `usage` (the enqueue).

They are recorded in the `data_plane.stage.duration` histogram and in a `Server-Timing` response
header. `data_plane.overhead` is wall time minus gateway wait and retry backoff, with buckets around
10 ms. For a stream it is measured to the first event. Stages are histograms, not spans: five child
spans per request would cost more than they tell. Requests keep the `ai.request` and `ai.attempt`
spans.

**8. Deployment split.** `src/data-plane-main.ts` (`pnpm start:data-plane`) starts a Nest process
with only configuration, logging, health, database, gateway and the data-plane module. It can run
behind path routing that sends `/v1/ai/*` to it and everything else to the API. A test pins its
import graph and boots it alone over a database the control plane compiled. The monolith still
serves `/v1/ai/*` too, so the split is a deployment choice, not a requirement.

**Cheap speed fixes made with this decision:**

- Fastify replaces Express, updating ADR 0001's HTTP adapter choice.
- Portkey calls reuse keep-alive connections; this is tested.
- Streams pass through without buffering.
- No synchronous database writes remain on the request path except the idempotency claim.

**Go trigger.** Move invoke and stream to Go when either of these holds over a representative week:

- `data_plane.overhead` p99 exceeds **10 ms**;
- the data plane's compute cost exceeds **X per N concurrent streams**.

X and N are open: an operator sets them from its own production stream volumes and hosting price.

## Alternatives considered

- **Rewrite the live path in Go now.** No measurement says it is needed, and it would mean a
  second toolchain and deployment before the contracts are stable.
- **Keep `AiService` and only add caching.** Caching hierarchy walks and joins keeps the live path
  coupled to every management module and their tables; a rewrite would have to port all of them.
- **Redis for snapshots, counters or the usage queue.** New infrastructure (AGENTS.md) for what
  Postgres `LISTEN`/`NOTIFY`, a table and an in-process queue already do at this scale.
- **Synchronous ledger writes (as before).** Several round trips per request on the hot path; the
  async writer trades them for a documented crash window.
- **dependency-cruiser for the boundary.** It would be a new dependency; an inline ESLint rule
  with an allowlist and a graph test gives the same guarantee.

## Consequences

- **Eventual consistency, bounded.** Configuration changed outside an HTTP request (seeding
  scripts, SQL) reaches the data plane through triggers, `NOTIFY` and the compiler: normally
  within milliseconds, at worst one poll (`SNAPSHOT_COMPILE_POLL_MS`, 5 s), with readers failing
  closed meanwhile. A provider-rejected credential is marked invalid by the follower after the
  writer's next flush, not inside the failing request.
- **Crash window.** Usage records still queued when a process dies are lost (at most one flush
  interval plus backlog; `DATA_PLANE_USAGE_FLUSH_MS`, 200 ms). Shutdown flushes. When the queue
  passes `DATA_PLANE_USAGE_QUEUE_LIMIT`, new requests are refused with a retryable 503 before
  any provider call.
- **Concurrency limits are cluster-wide and cost a little.** Limited scopes add a lock, a count,
  an insert and a delete per request. A renewal that fails (database briefly unreachable) can let
  a lease expire early, so the limit is briefly soft rather than blocking traffic. Leases left by a
  crashed process hold their slots for at most the TTL cap plus grace.
- **No `in_progress` rows.** A request appears in the ledger only once it has finished.
- **The console playground** moved to `POST /v1/playground/invoke` (console sessions only), since
  `/v1/ai/*` accepts platform API keys only.
- **Duplicate idempotency keys** still answer `409 ai_duplicate_request` naming the original
  request, but no longer say whether it is still in progress (the claim is separate from the
  ledger row, which appears once the request finishes).
- Tests read the ledger after flushing the writer (`test/support/settle.ts`).

## Revisit when

- `data_plane.overhead` p99 exceeds 10 ms, or stream cost exceeds the chosen X at N streams: move
  invoke and stream to Go behind the same OpenAPI document, snapshot and ledger contracts.
- Lease traffic on a hot scope (one lock per admission) shows up in `data_plane.stage.duration`
  for the `quota` stage.
- The crash window becomes unacceptable for billing (for example, prepaid credit): add a durable
  local spool or write-ahead before the batch.
- Snapshot documents grow large enough that per-key or per-scope recompiles of a whole product
  are slow.
