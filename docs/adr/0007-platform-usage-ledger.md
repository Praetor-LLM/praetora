# 0007 — Platform-owned usage ledger independent of gateway analytics

- **Status:** Accepted
- **Date:** 2026-10-23

## Context

Portkey analytics are workspace-centric, not aware of our tenant hierarchy or
payer policy, and can change or become unavailable. Application usage and
audit must be queryable by our own dimensions.

## Decision

- The platform records, in PostgreSQL, one **logical AI request** row and one
  **provider attempt** row per gateway attempt (retries and fallbacks
  included). Logical counts never double-count; per-attempt token usage is
  still attributable.
- Attribution: product tenant, customer tenant, resource scope, actor (when
  permitted), capability/feature, provider, model, credential mode/owner,
  payer, environment, billing period, correlation and safe gateway IDs.
- Tokens and cost are stored with **provenance** (`provider_reported` |
  `gateway_reported` | `platform_estimate`) and never fabricated.
- Ingestion is idempotent (logical request ID + attempt number).
- Portkey telemetry is complementary: used for debugging and reconciliation,
  never as the sole accounting source.
- Audit events (credential and policy changes, admin actions) are tenant-scoped
  and secret-free.

## Consequences

- Extra writes on the request path; acceptable for the initial scale. Writes
  are batched/async only if measurements require it.

## Revisit when

- Write volume makes synchronous ledger writes a latency problem.
- A data warehouse or billing system becomes the consumer of record.
