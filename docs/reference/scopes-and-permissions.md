# Scopes, permissions and roles

Two separate systems control access:

- **Scopes** say what a product may do on tenant routes (`/v1/...`). API keys carry them, and so
  do console users working in a product console.
- **Console permissions** say what a user may do on the platform pages and the admin API
  (`/v1/admin/...`).

[Organization membership](../organizations.md) delegates access to the products of a
single organization. Its `admin` and `viewer` roles are separate from the installation
roles below. Only grants covering the requested customer contribute scopes.

## API scopes

There are 15 scopes and no wildcards. Grant each one explicitly.

| Scope                | Allows                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai:invoke`          | `POST /v1/ai/invoke`, `POST /v1/ai/stream`, `POST /v1/web/*`, `GET /v1/capabilities`, the console Playground; generating retrieval answers |
| `credentials:read`   | List and view provider credentials                                                                                                         |
| `credentials:manage` | Add, rotate, disable, enable and delete provider credentials                                                                               |
| `models:read`        | View the model catalog and model policy                                                                                                    |
| `models:manage`      | Change the model policy                                                                                                                    |
| `prompts:read`       | List and view prompt versions                                                                                                              |
| `prompts:manage`     | Create, activate and retire prompt versions                                                                                                |
| `usage:read`         | Usage reports, request history, quotas and the billing policy                                                                              |
| `billing:manage`     | Change quotas. Payer changes also require an installation console manager                                                                  |
| `audit:read`         | Read the audit log                                                                                                                         |
| `documents:read`     | List documents, search, and (with `ai:invoke`) answer                                                                                      |
| `documents:write`    | Ingest and delete documents                                                                                                                |
| `jobs:read`          | List and view jobs                                                                                                                         |
| `jobs:manage`        | Cancel jobs                                                                                                                                |
| `customers:manage`   | Create customer tenants with `POST /v1/customers` (product-level keys only)                                                                |

### Suggested key profiles

| Profile            | Scopes                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| AI features only   | `ai:invoke`                                                                                                                            |
| Product backend    | `ai:invoke`, `credentials:read`, `credentials:manage`, `models:read`, `prompts:read`, `documents:read`, `documents:write`, `jobs:read` |
| Reporting service  | `usage:read`, `audit:read`                                                                                                             |
| Full product admin | All 15                                                                                                                                 |

Narrow keys further with allowed customers and allowed resource types when they're issued.

## Product console access levels

When a user is given access to a product (**Users › Product access**), they choose a level:

| Level           | Scopes in that product                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **Read-only**   | The 7 read scopes: `credentials:read`, `models:read`, `prompts:read`, `usage:read`, `audit:read`, `documents:read`, `jobs:read` |
| **Developer**   | `ai:invoke`, `models:read`, `prompts:read`, `prompts:manage`, `documents:read`, `documents:write`, `jobs:read`                  |
| **Full access** | All 15 scopes                                                                                                                   |
| **Custom**      | Any subset                                                                                                                      |

A grant can also be limited to some of the product's customers. The console shows the exact
scopes for each level when you choose it.

## Console permissions

| Permission        | Allows                                                            |
| ----------------- | ----------------------------------------------------------------- |
| `admins:read`     | View users                                                        |
| `admins:manage`   | Add, change, disable and reset users; manage their product access |
| `tenants:read`    | View products and customers                                       |
| `tenants:manage`  | Create, suspend and reactivate products and customers             |
| `keys:read`       | View API keys (never their secrets)                               |
| `keys:manage`     | Issue and revoke API keys                                         |
| `grants:read`     | View access grants                                                |
| `grants:manage`   | Create and delete access grants                                   |
| `operations:run`  | Run operations, such as credential reconciliation                 |
| `monitoring:read` | Platform overview, platform and product usage                     |
| `audit:read`      | The platform audit trail and products' audit trails               |
| `consoles:read`   | Read-only access to every product console                         |
| `consoles:manage` | Full access to every product console                              |

## Roles

| Permission        | owner | admin | operator | viewer | member |
| ----------------- | :---: | :---: | :------: | :----: | :----: |
| `admins:read`     |   ✓   |   ✓   |          |   ✓    |        |
| `admins:manage`   |   ✓   |       |          |        |        |
| `tenants:read`    |   ✓   |   ✓   |    ✓     |   ✓    |        |
| `tenants:manage`  |   ✓   |   ✓   |    ✓     |        |        |
| `keys:read`       |   ✓   |   ✓   |    ✓     |   ✓    |        |
| `keys:manage`     |   ✓   |   ✓   |    ✓     |        |        |
| `grants:read`     |   ✓   |   ✓   |    ✓     |   ✓    |        |
| `grants:manage`   |   ✓   |   ✓   |    ✓     |        |        |
| `operations:run`  |   ✓   |   ✓   |    ✓     |        |        |
| `monitoring:read` |   ✓   |   ✓   |    ✓     |   ✓    |        |
| `audit:read`      |   ✓   |   ✓   |          |   ✓    |        |
| `consoles:read`   |   ✓   |   ✓   |    ✓     |   ✓    |        |
| `consoles:manage` |   ✓   |   ✓   |          |        |        |

A **custom** role holds any subset you choose. Members can open products through organization membership or direct grants.

## Rules that prevent escalation

- Nobody changes their own role, status, password reset, two-step verification or product
  access through user management; self-service is under **My security**.
- You can grant only permissions you hold, and only product access you hold in that product.
- You can manage only accounts whose permissions you hold.
- At least one active account always keeps `admins:manage`.
- Sensitive changes need a fresh authenticator code (step-up).
