---
name: tenant-isolation
description: Use when writing or reviewing code that reads or writes tenant-owned data, adds an authenticated endpoint, enqueues or executes a job, or changes authentication, tenant claims, scopes or grants in Praetor LLM.
---

# Tenant isolation and authorization

Contract: `docs/tenancy-and-authorization.md` (ADR 0003). Code: `src/platform-auth/`,
`src/tenancy/`.

## When to use

- Adding a controller or route under `/v1`.
- Reading or writing any record with a tenant owner (credentials, documents, chunks, jobs,
  usage, prompts, policies).
- Enqueuing or executing a job.
- Changing API keys, tenant headers, scopes or grants.

## Steps

1. **Routes:** rely on the global `PlatformAuthGuard`. Never add `@Public()` to anything that
   touches tenant data. Declare the route scope with `@RequireScopes('<action>')`.
2. **Context:** take `@Ctx() ctx: RequestContext` in the controller and pass `ctx` explicitly to
   services. Never read tenant, customer or resource IDs from the body, query, params or ad-hoc
   headers. Only the guard turns headers into context.
3. **Records:** store an `OwnerScope` (product tenant, customer tenant or `null`, resource scope
   or `null`) on every tenant-owned record. Before returning or mutating one, call
   `authz.authorizeOrThrow(ctx, action, owner)`.
4. **Queries:** filter every query by the trusted scope as well. Repositories take
   `tenantScopeFromContext(ctx)` as their first argument (`database-migrations` skill,
   `docs/persistence.md`). The policy check does not replace scoped queries.
5. **New actions:** add the action to `PLATFORM_ACTIONS` (no wildcards) and document it in
   `docs/tenancy-and-authorization.md`.
6. **Cross-level access:** model it as an explicit `AccessGrant`. Never infer it from
   `parentCustomerTenantId`.
7. **Jobs:** persist `toTrustedContextReference(ctx)` and at execution call
   `TrustedContextRehydrator.rehydrate()`. On `TenantContextRejectedError`, fail the job
   terminally. Never use tenant fields from the payload directly.

## Guardrails

- Cross-tenant denials are 404 `not_found`; missing scopes are 403 `insufficient_scope`.
  Messages stay generic.
- Never log API keys, secrets, `Authorization` headers or tenant claim values; key IDs and
  reasons are fine.
- `actorId` is attribution only, never an authorization input.

## Validation

Every tenant-data change needs tests for:

- own-scope access allowed;
- cross-product denied;
- cross-customer (sibling, parent → child, child → parent) denied;
- cross-resource denied;
- grant-based access limited to the granted action.

Use `test/support/tenancy-fixtures.ts` for e2e tests.
