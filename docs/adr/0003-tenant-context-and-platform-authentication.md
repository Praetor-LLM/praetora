# 0003 — Hierarchical tenant context and platform authentication

- **Status:** Accepted (key allowance semantics refined by 0016; key prefix set by 0022)
- **Date:** 2026-10-23

## Context

The platform, not Portkey or any consuming product, owns tenancy and
authorization. Consuming products are machine
clients; they cannot reuse a product's end-user session as proof of
identity toward the platform.

## Decision

### Generic hierarchy

`ProductTenant` → optional `CustomerTenant` → `ResourceScope`.

- **ProductTenant** — a consuming product/environment registered with the
  platform (e.g. "product X, production"). Resolved only from the
  authenticated product credential.
- **CustomerTenant** — an optional organization/customer inside a product.
  Generic: the platform does not know what the product calls it.
- **ResourceScope** — an optional typed, product-defined resource reference
  (`type` + `id`, both opaque strings) used to scope data such as documents
  or jobs.
- Hierarchy grants nothing by itself. Parent → child and child → parent access
  require an explicit policy grant.

### Platform authentication (machine-to-machine)

- Each consuming product authenticates with a **platform API key** issued by
  the platform: `prt_<env>_<keyId>_<secret>` (high-entropy secret).
  Only `keyId`, a SHA-256 hash of the secret, scopes, status, expiry and
  timestamps are stored. Comparison is constant-time. Keys are rotatable with
  overlap and revocable.
- Keys carry **scopes** (e.g. `ai:invoke`, `credentials:manage`,
  `usage:read`, `admin:*`), enforced by Nest guards.
- The product may assert `customerTenantId`, `resourceScope` and an `actor`
  (end-user reference) per request. These are **claims to validate**, not
  identity: the customer tenant must exist under the authenticated product
  tenant and the key must be allowed to act for it; actor IDs are recorded for
  attribution only.
- A caller-supplied product/tenant ID in a body, header or queue payload is
  never proof of identity.
- OAuth2 client-credentials / signed JWT (e.g. private-key JWT) is the
  documented upgrade path if a product needs short-lived tokens or a
  third-party IdP; the `RequestContext` contract does not change.

### Trusted `RequestContext`

Built once per request by `platform-auth` after authentication and
authorization, immutable afterwards, passed explicitly to services (and
available via request-scoped accessors for logging). Fields: correlation ID,
authenticated principal (product key ID + product tenant ID), optional
customer tenant, optional resource scope, optional actor, granted scopes,
environment. Jobs persist the context references and **re-validate** them at
execution and result retrieval.

### Credentials are distinct

Three credential classes never mix: platform API keys (product → platform),
provider credentials (BYOK keys, held by Portkey), and Portkey
administrative/workspace keys (platform → Portkey, held in platform secrets).

## Alternatives considered

- Reuse a product's end-user JWTs — couples the platform to one product's IdP and trusts
  product-specific claims.
- mTLS only — strong but heavy for early consumers; may complement API keys.
- One tenant table with free-form parent pointer and inherited access —
  rejected: implicit inheritance is the cross-tenant leak we must prevent.

## Consequences

- Every repository/query for tenant-owned data takes a trusted scope argument
  .
- Tests must cover cross-product, cross-customer and cross-resource denial
  .

## Revisit when

- A product requires delegated end-user tokens or a third-party IdP.
- Regulatory needs require per-tenant cryptographic isolation.
