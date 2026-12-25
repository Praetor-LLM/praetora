# Tenancy, authentication and authorization

How the platform decides who is calling and what they may touch. Decisions are
recorded in ADRs 0003, 0020 and 0021. [ADR 0030](adr/0030-organization-access.md) defines the organization boundary. Code:
`src/platform-auth/`, `src/tenancy/`.

## Hierarchy

```text
Installation
└── Organization
    └── Product tenant (product-level data)
        └── Customer tenant (customer-level data)
            └── Resource scope (type and ID)
```

- **Organization:** administrative owner of one or more products. Each product has exactly one
  immutable owner. The CLI creates products under the built-in `default` organization.
- **Product tenant:** a consuming product and environment with a globally unique ID. Machine
  authentication derives it from the verified key. Console access requires verified delegation.
- **Customer tenant:** an optional organization inside a product. Customers may have a parent
  customer (generic hierarchy).
- **Resource scope:** an optional product-defined `{ type, id }`, opaque to the platform.
- **Hierarchy grants nothing by itself.** Access across levels needs an explicit `AccessGrant`.

## Organization selection

Choose the route and credential according to the requested action.

| Request           | Source of authority                                                                          | Boundary                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Product admin API | Session and installation permissions or live membership selected by `x-praetor-organization` | AdminAuthGuard checks route and permission. AdminTenantsController filters by owner |
| Product console   | Active session and `x-praetor-product` claim                                                 | ConsoleAccessService looks up ownership and computes delegated access               |
| Machine API       | Authenticated product key                                                                    | Key determines product. Neither header can move the key into another product        |

For selected administration, an invalid selector or missing role gives 403. A foreign product
lookup gives 404. An alias conflict gives 409 within its organization. The guard
sets explicit administrative authority only after verifying the session and required permissions.
An omitted header selects installation permissions alone. Product repository methods require
an explicit scope even for installation operations. The repository resolves the product under
that authority and returns a TenantScope derived from the stored row. Administration passes that
scope to customer, grant, key, audit and reporting operations. The CLI uses installation authority. The snapshot compiler reads runtime policy by product ID.

The optional administration policy hook covers selected administration only. Machine inference uses compiled
product and customer policies. Live organization policy also controls console access, key use, job rehydration and each inference dispatch.
See the [delegated administration guide](admin.md#delegated-administration).

## Authenticating a consuming product

```http
GET /v1/context HTTP/1.1
Authorization: Bearer prt_<environment>_<keyId>_<secret>
x-customer-tenant-id: cust-123      (optional)
x-resource-type: collection         (optional, together with x-resource-id)
x-resource-id: c-42
x-actor-id: user-7                  (optional, attribution only)
```

- **Key format:** `prt_<environment>_<24-hex keyId>_<64-hex secret>`. The environment must equal
  `PLATFORM_ENVIRONMENT`, so a dev key never works in prod. Only `keyId`, a SHA-256 hash of the
  secret, scopes, status, expiry and allowances are stored. The secret is compared in constant
  time.
- **Default deny:** `PlatformAuthGuard` is global. Every route requires a key except those
  marked `@Public()` (health probes only).
- **Order of checks:**
  1. Authenticate the key (`401`).
  2. Parse the tenant headers (`400`).
  3. Validate the claims against stored relationships (`403`).
  4. Check route scopes (`403`).
  5. Attach the trusted `RequestContext`.

  No tenant data is read before step 1 succeeds.

- **Claims are validated, never trusted:**
  - The customer tenant must exist **under the key's product**, be active, and be in the key's
    `allowedCustomerTenantIds` (`null` = any customer of that product).
  - The resource type must be in the key's `allowedResourceTypes` (`null` = any).
  - Allowances are an **upper bound on the context the key can resolve**, not a filter on the
    claims that happen to be present. A key with a non-null `allowedCustomerTenantIds` must send
    an allowed `x-customer-tenant-id` (omitting it would otherwise yield a product-level context),
    and a key with a non-null `allowedResourceTypes` must send an allowed resource. Both fail with
    the generic 403. The same rule applies when a job's context is re-validated at execution.
  - Another product's customer looks identical to a missing one.
- **Actor:** `x-actor-id` is recorded for attribution and never used for authorization. End-user
  identity remains the product's responsibility.
- **Separate credentials:** platform API keys, provider BYOK keys and gateway keys (Portkey or
  LiteLLM) are distinct and never interchangeable (ADR 0003, 0005, 0024).

`GET /v1/context` returns the context the caller's key and headers resolve to. Use it to verify
an integration.

## Error responses

| Situation                                                                            | Status | `error.code`            |
| ------------------------------------------------------------------------------------ | ------ | ----------------------- |
| Missing, malformed, wrong-environment, unknown, wrong-secret, revoked or expired key | 401    | `unauthenticated`       |
| Malformed tenant header (names the header, never the value)                          | 400    | `validation_failed`     |
| Inactive product; unknown, inactive or disallowed customer; disallowed resource type | 403    | `tenant_context_denied` |
| Key lacks the route's scope                                                          | 403    | `insufficient_scope`    |
| Record owned by another product, customer or resource                                | 404    | `not_found`             |

Every message is generic, so a caller cannot tell which check failed or whether another tenant's
data exists. The specific reason is logged server-side with the key ID only.

## Scopes (platform actions)

`ai:invoke`, `credentials:read`, `credentials:manage`, `models:read`, `models:manage`,
`prompts:read`, `prompts:manage`, `usage:read`, `billing:manage`, `audit:read`,
`documents:read`, `documents:write`, `jobs:read`, `jobs:manage`.

`billing:manage` controls quotas. Payer writes additionally require an installation console manager and `audit:read` reads the
tenant-scoped audit trail.

These cover the policies the ticket requires: inference, credential management, model/prompt
administration, usage access, document retrieval and job access. There are no wildcards; every
scope is granted explicitly.

## Record-level authorization

Services that touch tenant-owned records call `AuthorizationService` with the trusted context,
the action and the record's `OwnerScope`:

```ts
await this.authz.authorizeOrThrow(ctx, 'documents:read', {
  productTenantId: doc.productTenantId,
  customerTenantId: doc.customerTenantId,
  resourceScope: doc.resourceScope,
});
```

Rules, applied in order:

1. The key must carry the action's scope (otherwise `insufficient_scope`).
2. A record of another product tenant is never accessible.
3. Same customer tenant (including "none") and same resource scope (including "none") → allowed.
4. Anything else needs an `AccessGrant` matching the caller level, the target and the action.
   This covers parent → child, child → parent, siblings, product → customer, and customer →
   its own resource-scoped data without a resource scope. Callers acting in a resource scope
   cannot use grants.

`AccessGrant` fields:

- `granteeCustomerTenantId`: `null` means product-level callers.
- `targetCustomerTenantId`: one customer, `ALL_CUSTOMER_TENANTS` (`'*'`), or `null` for
  product-level data. `'*'` never matches product-level data.
- `includeResourceScoped`: whether resource-scoped records under the target are covered.
- `actions`: the scopes the grant applies to.

Repositories must still filter queries by the trusted scope. `AuthorizationService` is
the policy check, not a replacement for scoped queries.

## Propagating context to workers

Jobs must not trust tenant fields in their payload. When enqueuing, store
`toTrustedContextReference(ctx)`. It holds only references (key ID, product/customer IDs,
resource scope, actor, correlation ID, scopes) and no secrets. At execution, call
`TrustedContextRehydrator.rehydrate(reference)`, which:

1. Validates the reference shape. Version `1` identifies a key and version `2` a console user.
2. For v1, requires the key to still exist, be active and unexpired. For v2, checks current delegation for the stored product, user ID and username.
3. For v1, requires the key to still belong to the referenced product. A tampered product or swapped key
   is rejected.
4. Re-validates customer and resource claims with the same rules as HTTP requests.
5. Grants the **intersection** of the enqueued scopes and current key or delegation scopes, so
   revocations take effect and a payload can never add scopes.

On failure it throws `TenantContextRejectedError`. The job should end in a terminal, non-retried
state.

## Storage

`ProductApiKeyStore` and `TenancyDirectory` are ports with PostgreSQL implementations
(`PostgresProductApiKeyStore`, `PostgresTenancyDirectory`) bound under `PRODUCT_API_KEY_STORE` and
`TENANCY_DIRECTORY`. Tables, scoping rules and retention are in `docs/persistence.md`. Tenants,
grants and keys are provisioned by platform administrators through the admin API and web console
(`docs/admin.md`, ADR 0020), or with the operator CLI (`pnpm admin ...`). These paths emit audit events. Use the audited organization API for provisioning.
Product API keys never reach `/v1/admin`. Console users can act on tenant routes only through a
product console (ADR 0021): no Authorization header, a valid console session, `x-praetor-product`
and an anti-CSRF token on changes. The same resolver then validates the product, customer claims
and the user's scopes, and the actor is set to `user:<username>`. Requests with an Authorization
header always use the API-key path.
