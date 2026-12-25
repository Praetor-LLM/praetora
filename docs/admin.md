# Platform administration and users

How the organization that runs this deployment manages and monitors it (ADR 0020). Administrators
use the web console (`docs/console.md`) or the admin API under `/v1/admin`. Products keep using
platform API keys; the two never mix.

## First administrator

Once the [local database is initialized](getting-started/installation.md), create the first account from the repository root. Run this once.

```bash
pnpm admin platform-admin:bootstrap alice --name "Alice Example"
```

The command:

- works only while no administrator exists;
- prints a one-time password once (it is not stored).

At first sign-in the owner:

1. enters the one-time password;
2. chooses a password (12 to 128 characters);
3. sets up an authenticator app by scanning a QR code (any TOTP app: 1Password, Google
   Authenticator, Microsoft Authenticator, Authy, Bitwarden and others);
4. saves 10 recovery codes.

Nothing else is reachable until all four steps are done.

## Roles

These roles apply to the installation. Organization roles are separate.

| Role     | Permissions                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------------------- |
| owner    | everything, including `consoles:manage` (full access to every product console)                                        |
| admin    | everything except `admins:manage`                                                                                     |
| operator | `tenants:read/manage`, `keys:read/manage`, `grants:read/manage`, `operations:run`, `monitoring:read`, `consoles:read` |
| viewer   | `admins:read`, `tenants:read`, `keys:read`, `grants:read`, `monitoring:read`, `audit:read`, `consoles:read`           |
| member   | no installation permissions, may have memberships or product grants                                                   |
| custom   | any subset of the 13 permissions                                                                                      |

**Product consoles (ADR 0021).** A user opens a product's console from Home, Products or the
sidebar switcher. Access comes from:

- `consoles:manage`: all product scopes in every product;
- `consoles:read`: read scopes in every product;
- a **per-product grant** (Users › Product access): chosen scopes, optionally limited to some
  customers.
- an organization membership for the product owner. An organization admin gets all product
  actions, including quota management. Payer changes also require installation consoles:manage. An organization viewer gets read actions.

Only rules covering the requested customer contribute actions. A viewer can hold a separate invoke grant for just one customer. In a product console, the platform records every action as
actor `user:<username>`. API keys are never used in the console.

Rules the API enforces:

- Nobody changes their own role, status, password reset, second factor or product access
  through user management. Self-service is under My security.
- You can grant only permissions you hold, and only product access you hold in that product.
- You manage only accounts whose permissions you hold.
- At least one active account keeps `admins:manage`.
- Account changes, product access changes, API key issue and revoke, product suspension and new
  recovery codes need a fresh authenticator code (step-up, default 10 minutes).

## Delegated administration

Use an active account with installation role `member` and no installation permissions for
delegated access. After MFA, `GET /v1/admin/auth/memberships` lists the account's organization
IDs and roles. The standalone UI does not select organizations yet. API clients can select one
with `x-praetor-organization` on `/v1/admin/products` and its descendants.

| Selected authority  | Available product administration                                           |
| ------------------- | -------------------------------------------------------------------------- |
| Organization viewer | Product and customer reads, key summaries, grants, usage and product audit |
| Organization admin  | Viewer actions plus product, customer, grant and key management            |
| No selection        | Installation permissions only, with new products assigned to `default`     |

A selector on global user or platform management routes is rejected. For the product console
use `x-praetor-product` instead. Live access is computed from the product's stored owner, roles
and grants. See [request resolution](tenancy-and-authorization.md#organization-selection).

### Organization operations

Use GET /v1/admin/organizations for the inventory. POST to the same path requires
admins:manage, tenants:manage, CSRF and fresh MFA. Each accepted change commits with its audit event.
Include the action and the fields below.

| Action     | Fields                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------- |
| create     | organizationId                                                                            |
| status     | organizationId, status (active or suspended)                                              |
| membership | organizationId, adminId, role (viewer, admin or null for removal)                         |
| link       | adminId, issuer, subject from the verified identity                                       |
| unlink     | adminId, linkId from the inventory                                                        |
| policy     | organizationId, expectedRevision, entitled, platformFunding, allowedModels, dailyRequests |

For policy, supply the current policyRevision as expectedRevision. Reload after a conflict.
Use null for unlimited requests or inherited models. Zero requests or an empty model list blocks inference.
An installation product hold survives delegated reactivation.
Organization-selected product creation treats id as a case-insensitive alias. Save the returned opaque id for all routes.
Standalone creation preserves caller-supplied IDs.

## Offboarding

1. For complete removal disable the account and revoke sessions. For one organization remove
   its membership and review independent product grants and installation privileges. Preserve
   unrelated memberships. Review active sessions separately.
2. Unlink external identities when appropriate. IdP removal alone leaves local login available.
   Unlinking revokes sessions. Changes to role, permissions or status invalidate pending and active sessions.
3. Check issuerId, purpose and responsibleOwner in the key inventory. Membership removal or role
   change revokes personal keys for that organization. Review independently issued keys against the audit log.
4. Revoke personal and exposed keys. For service integrations identify the responsible owner,
   rotate credentials as needed and confirm replacement before retiring an in-use service key.
   Review queued work and verify that removed authority can no longer access the product.

See [organization access](organizations.md) for context.

## What administrators can do

| Area             | Console page                     | API                                                                                                                          |
| ---------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Monitoring       | Home                             | `GET /v1/admin/platform/overview`, `GET /v1/admin/platform/usage`                                                            |
| Products         | Products                         | `GET, POST /v1/admin/products`, `PUT …/{id}/status`                                                                          |
| Customers        | Product › Customers              | `GET, POST …/{id}/customers`, `PUT …/customers/{cid}/status`                                                                 |
| API keys         | Product › API keys               | `GET, POST …/{id}/keys`, `POST …/keys/{keyId}/revoke`                                                                        |
| Access grants    | Product › Access grants          | `GET, POST …/{id}/grants`, `DELETE …/grants/{grantId}`                                                                       |
| Product usage    | Product › Usage                  | `GET …/{id}/usage?from&to&groupBy`                                                                                           |
| Product audit    | Product › Audit trail            | `GET …/{id}/audit-events`                                                                                                    |
| Users            | Users                            | `GET, POST /v1/admin/admins`, `PATCH …/{id}`, `POST …/{id}/{disable,enable,reset-password,reset-mfa,unlock,revoke-sessions}` |
| Product access   | Users › Product access           | `GET …/{id}/product-access`, `PUT, DELETE …/{id}/product-access/{product}`                                                   |
| Product consoles | Home, Products, sidebar switcher | tenant routes `/v1/**` with the session and `x-praetor-product` (ADR 0021); `GET /v1/admin/auth/products`                    |
| Admin audit      | Audit trail                      | `GET /v1/admin/platform/audit-events`                                                                                        |
| Operations       | Health & operations              | `POST /v1/admin/platform/operations/credentials-reconcile`                                                                   |
| Own security     | My security                      | `/v1/admin/auth/{session,password,step-up,recovery-codes,sessions,logout}`                                                   |

Every change is written to the administrator audit trail. Tenant changes are also written to the
product's own trail as actor `admin:<username>`.

## Security model

- **Local sign-in:** password (scrypt), then TOTP or a single-use recovery code. TOTP codes cannot be
  replayed.
- **Optional external first factor.** An identity integration can submit a single-use token to the same
  `POST /v1/admin/auth/login` route for a linked, fully enrolled member. The normal MFA
  challenge follows. [Provider requirements](organizations.md#optional-integrations).
- **Session:** a 256-bit token in an HttpOnly, SameSite=Strict cookie (`__Host-praetor_admin` in
  production). Only its hash is stored.
  - Idle timeout `ADMIN_SESSION_IDLE_MINUTES` (30); absolute timeout `ADMIN_SESSION_MAX_HOURS` (12).
  - The token changes at every sign-in stage.
  - Changing your password signs out your other sessions.
- **CSRF:**
  - every admin request needs the `x-praetor-admin: 1` header;
  - every change also needs `x-csrf-token`, which the console receives from the session endpoint.
- **Throttling:**
  - `ADMIN_LOGIN_MAX_PER_IP` attempts per `ADMIN_LOGIN_WINDOW_MINUTES` per client IP, per instance;
  - an account locks after `ADMIN_LOCKOUT_THRESHOLD` consecutive failures for
    `ADMIN_LOCKOUT_MINUTES`, doubling each time up to 24 hours.
  - Unknown usernames behave the same way.
  - Behind a reverse proxy, set `TRUST_PROXY_HOPS` so the real client IP is used.
- **Secrets at rest:** TOTP seeds are encrypted with AES-256-GCM under `ADMIN_ENCRYPTION_KEY`.
  Recovery codes, session tokens and passwords are stored only as hashes; recovery-code hashes are
  keyed with a key derived from `ADMIN_ENCRYPTION_KEY`.
- **Errors** never say whether a username exists or which factor failed.

## Recovery

| Situation                                | What to do                                                                                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| Lost authenticator, has recovery codes   | Sign in with a recovery code; ask an account manager to reset two-step verification           |
| Forgotten password                       | An account manager resets it (one-time password shown once)                                   |
| Account locked by failed attempts        | Wait for the lock to expire, or an account manager unlocks it                                 |
| The only owner is locked out or lost MFA | Break-glass from the server: `node dist/cli/admin.js platform-admin:reset <username>`         |
| `ADMIN_ENCRYPTION_KEY` lost or changed   | Every administrator must re-enroll: run `platform-admin:reset` for each account               |
| Suspected account compromise             | Disable the account (signs it out everywhere), review the audit trail, reset password and MFA |

## Configuration

See `docs/operations/configuration.md`: `ADMIN_ENCRYPTION_KEY` (secret, required in production;
`openssl rand -base64 32`), `ADMIN_COOKIE_SECURE`, `ADMIN_SESSION_*`, `ADMIN_STEP_UP_MINUTES`,
`ADMIN_LOGIN_*`, `ADMIN_LOCKOUT_*`, `ADMIN_MFA_ISSUER` and `TRUST_PROXY_HOPS`.
