# 0021 — Console users and product consoles

- **Status:** Proposed (header names set by 0022)
- **Date:** 2026-11-08
- **Refines:** ADR 0020 (adds product access for console users), ADR 0003 (a second principal type
  on tenant routes), ADR 0019 (removes API-key sign-in and the demo from the console).

## Context

Requirements:

- Platform API keys are for products calling the API. People must never sign in to the console
  with them.
- Only administrators, and the users administrators create, use the console.
- Signed-in users open product consoles directly and manage products according to their
  permissions. There should be no "use a product key" step.

Until now the product console pages called tenant routes with a platform API key pasted into the
browser (ADR 0019).

## Decision

1. **The console has one identity: console users** (the `platform_admins` accounts of ADR 0020,
   shown as "Users").
   - The sign-in page offers only username, password and authenticator.
   - The API-key sign-in and the in-browser demo are removed. The demo's fake API remains only as
     a test fixture.
2. **Tenant routes accept a console user as a second principal type.**
   - A request takes this path when all of these hold:
     - it has **no Authorization header**;
     - it carries `x-praetor-admin: 1` and `x-praetor-product: <product>`;
     - it has a valid active console session cookie;
     - for changes, it carries the anti-CSRF token.
   - `PlatformAuthGuard` then asks the `CONSOLE_DELEGATION` port (implemented in admin-auth) for
     the user's access to that product. It builds the usual trusted `RequestContext` through the
     same `TenantContextResolver`: product active, customer claims validated, scopes checked.
   - An Authorization header always takes the API-key path, so the two credential classes never
     combine in one request.
   - `RequestContext.principal` is a union: `product_api_key` or `console_user` (user ID and
     username, `apiKeyId: null`).
3. **Attribution.**
   - Console actions carry actor `user:<username>`, set by the platform. A claimed `x-actor-id` is
     ignored.
   - The ledger and audit trails record `apiKeyId: null` with that actor, so per-person
     attribution is now real rather than claimed.
4. **Product access**, refined by [ADR 0030](0030-organization-access.md):
   - **Role permissions.** Owner and admin have `consoles:manage` across products.
     Operator and viewer have `consoles:read`.
   - **Organization membership.** An organization role covers that organization's products.
   - **Per-product grants** (`admin_product_access`) give explicit scopes, optionally limited to
     selected customers. Only grants covering the requested customer contribute scopes.
   - The **member** role has no installation permissions. Members can use organization
     memberships and direct product grants.
5. **Managing access.**
   - `GET/PUT/DELETE /v1/admin/admins/:id/product-access[/:product]` need `admins:manage` and
     step-up.
   - The ADR 0020 rules apply: no self-management; only manage accounts whose permissions you hold.
   - Nobody grants scopes or customers beyond their own access in that product.
   - `GET /v1/admin/auth/products` lists the consoles the signed-in user can open.
6. **Jobs.**
   - A job enqueued from a product console stores a version 2 trusted reference (user ID and
     username, never a session).
   - At execution the worker asks for the user's _current_ access. Revoked access or a disabled
     user stops queued work, as revoked API keys already do.
7. **Console routing.** Product consoles live under `/p/<product>/…`. The URL reopens the product
   with the session, so links and reloads work. The sidebar has a product switcher.

## Alternatives considered

- **Mint short-lived product API keys per user session.** This would put key material in the
  browser and in the key table, and blur attribution. Rejected.
- **A separate `/v1/admin/products/:id/console/**` copy of every tenant route.** This duplicates
  the API surface and risks drift in authorization. Rejected in favour of one guard with two
  principal types.
- **Mapping roles to per-product memberships only, with no global console permissions.** This is
  impractical for owners and operators of many products. Global permissions plus grants cover
  both.

## Consequences

- No platform API key ever enters the browser; keys stay server-to-server. This retires the
  residual risk recorded in ADR 0019.
- Platform administrators can act inside any product they have access to. The product's audit
  trail shows these actions as `user:<username>`.
- Tenant routes now depend, through a port, on the admin session. Route-protection and
  console-access tests cover both principal types.
- Members need a grant per product. There is no customer-level self-service yet: customers of a
  product still go through the product's own app.

## Revisit when

- Product teams need to invite their own users: add product-scoped user management, so
  per-product admins can grant access within their product.
- Single sign-on arrives (ADR 0020 follow-up): map IdP groups to roles and product grants.
