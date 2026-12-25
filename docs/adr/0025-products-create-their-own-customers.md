# 0025 — Products create their own customer tenants

- **Status:** Proposed
- **Date:** 2026-12-13

## Context

Customer tenants (ADR 0003) are created only by platform administrators: the CLI
(`customer:create`) and the admin API (`POST /v1/admin/products/{id}/customers`, ADR 0020). A
product that signs up its own accounts must therefore ask an administrator, or run the CLI, for
every new account before that account's users can call the platform. Products need to create
customers themselves, from their own onboarding flow.

Constraints from earlier decisions:

- The product tenant comes only from the authenticated credential (ADR 0003).
- Hierarchy grants nothing, and key allowances and customer policies only narrow authority
  (ADR 0016).
- API key scopes are a fixed list with no wildcards; console users act in a product with the
  same scopes (ADR 0021).

## Decision

1. **New API scope `customers:manage`.** It allows `POST /v1/customers` and nothing else. It is
   not implied by any other scope.
2. **Product level only.** The call must carry no `x-customer-tenant-id` and no resource
   headers. A customer-level or resource-scoped caller gets `403 product_level_required`, even
   with the scope: a customer never creates customers, and a parent customer gets no authority
   over a child (ADR 0016). Keys limited to some customers or resource types cannot make a
   product-level call at all (the existing tenant-context check), so they can never create
   customers.
3. **Same rules as the admin API.** The ID follows `ID_PATTERN` and is unique within the product;
   an existing ID returns `409 customer_exists` (also under concurrent creation). An optional
   `parentCustomerTenantId` must be another customer of the same product. New customers are
   `active`. The customer is written through `TenancyRepository.createCustomerTenant`, so the
   data plane's snapshot trigger marks policy snapshots stale exactly as for the admin API.
4. **Audit.** Each creation is recorded in the product's tenant audit trail as
   `customer_tenant.created`, with the key ID or console user and the product's `x-actor-id`.
5. **Create only.** Listing, suspending and deleting customers stay administrator actions for
   now. A product treats `409 customer_exists` as "already done", which makes onboarding retries
   idempotent.
6. **Console users.** The scope is a normal `PlatformAction`, so `consoles:manage` (every scope)
   and per-product grants that include it allow it. Today only the `owner` and `admin` roles hold
   `consoles:manage`, and both already hold `tenants:manage`, so no fixed role gains authority. A
   custom role with `consoles:manage` but without `tenants:manage` would; operators should keep
   the two together.
7. **Module.** The route lives in a new `customers` module. The tenancy module cannot host it:
   `platform-auth` depends on tenancy, and the controller needs `platform-auth`'s decorators.

## Consequences

- Products can onboard accounts without an administrator. A compromised key with
  `customers:manage` can create customers in its own product only; it cannot act for them unless
  it is unrestricted by customer, which such a key already is.
- There is no limit on the number of customers per product. If one is needed, it is a separate
  change (configuration plus a `429`).
- The console's scope list, presets and descriptions include the new scope ("Full access" and
  "Product admin" now have 15 scopes).

## Alternatives considered

- **Reuse an existing scope** (for example `credentials:manage`): rejected; it would silently
  widen every existing key.
- **Let products call the admin API**: rejected; product keys never reach admin routes
  (ADR 0020).
- **Allow customer-level callers to create child customers**: rejected; it would give hierarchy
  authority without an explicit policy (ADR 0003, 0016).
