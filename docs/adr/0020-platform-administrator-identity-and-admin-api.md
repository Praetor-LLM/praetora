# 0020 — Platform administrator identity and admin API

- **Status:** Proposed (header and cookie names set by 0022)
- **Date:** 2026-11-08
- **Refines:** ADR 0003 (adds a credential class), ADR 0019 (replaces the operator command builders).
- **Refined by:** ADR 0021 (console users open product consoles; `member` role; `consoles:*`
  permissions).

## Context

An organization deploys the platform on its own infrastructure and needs people to manage and
monitor it from the web console. Until now every operator action ran through the CLI
(`src/cli/admin.ts`) with direct database access. There was no identity for people at all: platform
API keys belong to products.

Requirements:

- the organization sets up its own first administrator;
- more administrators can be added, with limited or full permissions;
- everything the CLI does is available in the web console through admin APIs;
- strict security: a modern second factor that needs no email or phone provider, rate-limited
  sign-in, and the other usual safeguards.

Constraints:

- ADR 0003 keeps credential classes apart. Product keys must never manage the platform, and an
  administrator never acts as a tenant.
- ADR 0008 adds no infrastructure: no Redis, and no external identity provider assumed.
- Secrets are never logged, returned or stored in plaintext.

## Decision

1. **A fourth credential class: platform administrators.** They are stored in `platform_admins`,
   outside any tenant. They authenticate only to `/v1/admin/**`. Product API keys never reach those
   routes, and administrator sessions never reach tenant routes. `AdminController()` binds
   `AdminAuthGuard` and excludes the controller from `PlatformAuthGuard` in one decorator, so the
   two cannot be separated.
2. **Passwords:**
   - hashed with scrypt from `node:crypto` (N=2^15, r=8, p=1, 16-byte salt), no new dependency;
   - length-first policy of 12 to 128 characters, no username, small common-password list;
   - new and reset accounts get a 24-character one-time password, shown once, that must be
     changed at first sign-in.
3. **Second factor: TOTP (RFC 6238), mandatory for every account.**
   - It works with any authenticator app and needs no email, SMS or other provider.
   - Enrollment is forced at first sign-in, before anything else is reachable.
   - Replay is rejected: each 30-second step is accepted once, atomically.
   - 10 single-use recovery codes are issued. Only an HMAC-SHA-256 of each is stored, under a key
     derived from `ADMIN_ENCRYPTION_KEY` and bound to the account ID, so a copy of the database is
     not enough to guess them.
   - TOTP seeds are encrypted with AES-256-GCM under `ADMIN_ENCRYPTION_KEY`, bound to the account
     ID. That key is required in production, and the development key is refused there.
4. **Sessions:**
   - The session token is 256 random bits, in an HttpOnly, `SameSite=Strict` cookie. It uses the
     `__Host-` prefix and `Secure` flag in production (`ADMIN_COOKIE_SECURE` cannot be false there).
   - Only the token's SHA-256 is stored, so a database read yields no usable session.
   - Sign-in has stages: `password_change`, then `mfa_enrollment`, then `active`; or `mfa`, then
     `active`. Pending stages expire after 10 minutes, and the token rotates at every stage change.
   - Idle timeout is 30 minutes and absolute timeout 12 hours (both configurable).
   - Sessions are revoked on password change (all other sessions), disable, password reset and
     second-factor reset. Administrators can list and revoke their own sessions.
5. **CSRF:**
   - Every admin request must carry `x-praetor-admin: 1`. A cross-site page cannot send a custom
     header without a CORS preflight, and the API grants none. This also covers the sign-in
     endpoint (login CSRF).
   - Every state-changing request also carries `x-csrf-token`: an HMAC of the session token hash
     under a key derived from `ADMIN_ENCRYPTION_KEY`, recomputed on each request rather than stored.
6. **Sign-in throttling, with no new infrastructure:**
   - a per-IP sliding window across every sign-in step (default 20 per 15 minutes), kept in memory
     per instance;
   - per-account lockout in the database after 5 consecutive failures (15 minutes, doubling up to
     24 hours), shared across instances;
   - unknown usernames get the same responses, the same throttling and the same scrypt work, so
     they cannot be told apart from real accounts;
   - client IPs honour `TRUST_PROXY_HOPS`.
7. **Step-up:** account changes, API key issue and revoke, product suspension and recovery-code
   regeneration need a TOTP check within `ADMIN_STEP_UP_MINUTES` (default 10). The console prompts
   for the code and retries the action.
8. **Permissions:**
   - 11 permissions: `admins:read`/`manage`, `tenants:read`/`manage`, `keys:read`/`manage`,
     `grants:read`/`manage`, `operations:run`, `monitoring:read` and `audit:read`.
   - Roles: owner (all), admin (all but `admins:manage`), operator (tenants, keys, grants,
     operations, monitoring), viewer (read-only), and custom.
   - Escalation rules: nobody manages their own account through the admin API; an actor grants
     only permissions they hold and manages only accounts whose permissions they hold; at least one
     active account keeps `admins:manage`.
9. **Admin API.** It covers every CLI action: products, customers, grants (including delete,
   which the CLI lacked), API keys (plaintext returned once), and credential reconciliation. It
   adds product and platform usage, product and administrator audit trails, and a platform
   overview. These read-only, cross-tenant methods exist only for this API.
10. **Audit:**
    - `admin_audit_events` records sign-in attempts and failures, account changes and every admin
      change, with the actor, IP address and correlation ID. A trigger makes it append-only;
      retention deletes still work.
    - Each tenant change is also written to the product's own audit trail, with actor
      `admin:<username>`.
11. **Bootstrap and break-glass stay in the CLI**, which needs server access:
    - `platform-admin:bootstrap <username>` works only while no administrator exists;
    - `platform-admin:reset <username>` sets a new one-time password, removes the second factor,
      unlocks the account and revokes its sessions.
12. **Security headers on every response:** `nosniff`, `X-Frame-Options: DENY`,
    `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, and `no-store` on
    admin responses.

## Alternatives considered

- **WebAuthn and passkeys as the only second factor.** These are phishing-resistant, but need a
  library and a fixed relying-party origin per deployment. They are a follow-up next to TOTP, not
  instead of it.
- **Email or SMS one-time codes.** Rejected: they need a provider and are weaker.
- **An external identity provider (OIDC or SAML).** Many organizations have one, but it cannot be
  assumed for a self-hosted product. It is a follow-up that would map IdP groups to these roles.
- **JWTs in localStorage.** Rejected: readable by any XSS, and no server-side revocation.
- **Redis for rate limits and sessions.** Rejected by ADR 0008. PostgreSQL holds sessions and
  lockouts; the per-IP window is per instance, which is documented below.
- **Reusing product API keys with a super-scope.** Rejected: it mixes credential classes (ADR 0003).

## Consequences

- The web console can run the whole platform. The CLI remains for bootstrap, break-glass and
  automation.
- **New required production secret:** `ADMIN_ENCRYPTION_KEY`. If it is lost, every administrator
  must re-enroll their authenticator (`platform-admin:reset`). Key rotation is not automated yet.
- **The per-IP limit is per instance.** With N API instances an address gets up to N times the
  limit. The per-account lockout is global.
- Lockout lets an attacker who knows a username lock that account temporarily (denial of service).
  The lock is bounded, administrators can unlock it, and break-glass exists.
- The product console no longer uses platform API keys: ADR 0021 lets console users open product
  consoles with their session.

## Revisit when

- An organization requires single sign-on: add OIDC and map groups to roles.
- Phishing-resistant MFA is required: add WebAuthn and passkeys.
- More than one API instance serves admin traffic under attack: move the per-IP window to the
  database or a shared store.
- The encryption key must rotate: add key versions to sealed values.
