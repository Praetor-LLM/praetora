# HTTP API

The API is JSON over HTTPS, versioned in the path (`/v1`). Within v1, changes are additive only.
The AI routes (`/v1/ai/*`) are also published as an OpenAPI 3.1 document:
[`docs/contracts/openapi.json`](../contracts/openapi.json).

## Conventions

| Topic          | Convention                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Authentication | `Authorization: Bearer prt_…` on every route except health probes. See [Authentication](../concepts/authentication.md) |
| Tenant context | `x-customer-tenant-id`, `x-resource-type` + `x-resource-id`, `x-actor-id` (all optional claims)                        |
| Correlation    | Send `x-request-id` (≤128 chars of `A-Za-z0-9._:-`) or get a generated one; it's on every response                     |
| Bodies         | `Content-Type: application/json`, at most `HTTP_BODY_LIMIT` (1 MB by default)                                          |
| Unknown fields | Rejected                                                                                                               |
| Errors         | One envelope with a stable `code`. See [Errors](errors.md)                                                             |
| Pagination     | `?limit=` (1–500) and `?before=<ISO timestamp>`; results are newest first                                              |
| Caching        | Credential responses carry `Cache-Control: no-store`                                                                   |
| Timing         | `/v1/ai/*` responses carry `Server-Timing` with per-stage platform time and `overhead`                                 |

## Health

| Method | Path            | Auth | Description                                     |
| ------ | --------------- | ---- | ----------------------------------------------- |
| GET    | `/health/live`  | None | The process is up                               |
| GET    | `/health/ready` | None | Dependencies (the database) respond; 503 if not |

## Context

| Method | Path          | Scope | Description                                                      |
| ------ | ------------- | ----- | ---------------------------------------------------------------- |
| GET    | `/v1/context` | Any   | The product, customer, resource, actor and scopes you resolve to |

## Customers

| Method | Path            | Scope              | Description                                             |
| ------ | --------------- | ------------------ | ------------------------------------------------------- |
| POST   | `/v1/customers` | `customers:manage` | Create a customer `{id, parentCustomerTenantId?}` (201) |

Only product-level callers can create customers: a request that sends `x-customer-tenant-id` or
a resource scope, or uses a key limited to customers, gets `403`. `id` must match
`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`. An optional parent must be an existing customer of the
same product. An ID that already exists in your product returns `409 customer_exists`, so you
can treat creation as "ensure it exists". The customer is created `active` and is usable on the
next request. Suspending or deleting customers stays with platform administrators.

## AI

| Method | Path               | Scope       | Description                           | Guide                                                   |
| ------ | ------------------ | ----------- | ------------------------------------- | ------------------------------------------------------- |
| GET    | `/v1/capabilities` | `ai:invoke` | Capabilities with versions and status | [AI invocation](../guides/ai-invocation.md)             |
| POST   | `/v1/ai/invoke`    | `ai:invoke` | Run a capability                      | [AI invocation](../guides/ai-invocation.md)             |
| POST   | `/v1/ai/stream`    | `ai:invoke` | Run `text.generate`, streaming events | [AI invocation](../guides/ai-invocation.md#stream-text) |

`/v1/ai/*` accepts product API keys only. The console's AI Playground uses
`POST /v1/playground/invoke` and `/stream` (console sessions only, scope `ai:invoke`) with the same
request body and response, and calls the [web endpoints](#web) directly.

## Credentials (BYOK)

| Method | Path                           | Scope                | Description                             |
| ------ | ------------------------------ | -------------------- | --------------------------------------- |
| GET    | `/v1/credentials`              | `credentials:read`   | List credentials in your scope          |
| POST   | `/v1/credentials`              | `credentials:manage` | Add `{provider, apiKey, defaultModel?}` |
| GET    | `/v1/credentials/{id}`         | `credentials:read`   | View a credential                       |
| POST   | `/v1/credentials/{id}/rotate`  | `credentials:manage` | Replace the key `{apiKey}`              |
| POST   | `/v1/credentials/{id}/disable` | `credentials:manage` | Disable                                 |
| POST   | `/v1/credentials/{id}/enable`  | `credentials:manage` | Enable                                  |
| DELETE | `/v1/credentials/{id}`         | `credentials:manage` | Delete (204)                            |

Guide: [Bring your own key](../guides/byok-credentials.md).

## Models

| Method | Path               | Scope           | Description                                  |
| ------ | ------------------ | --------------- | -------------------------------------------- |
| GET    | `/v1/models`       | `models:read`   | Models you may use, with defaults            |
| GET    | `/v1/model-policy` | `models:read`   | Your level's policy and the effective policy |
| PUT    | `/v1/model-policy` | `models:manage` | Replace your level's policy                  |

Guide: [Model policy](../guides/model-policy.md).

## Prompts

| Method | Path                                             | Scope            | Description              |
| ------ | ------------------------------------------------ | ---------------- | ------------------------ |
| POST   | `/v1/prompts`                                    | `prompts:manage` | Create the next version  |
| GET    | `/v1/prompts`                                    | `prompts:read`   | List prompts             |
| GET    | `/v1/prompts/{name}/versions`                    | `prompts:read`   | List a prompt's versions |
| GET    | `/v1/prompts/{name}/versions/{version}`          | `prompts:read`   | View a version           |
| POST   | `/v1/prompts/{name}/versions/{version}/activate` | `prompts:manage` | Activate                 |
| POST   | `/v1/prompts/{name}/versions/{version}/retire`   | `prompts:manage` | Retire                   |

Guide: [Prompt management](../guides/prompts.md).

## Retrieval

| Method | Path                                   | Scope                         | Description                       |
| ------ | -------------------------------------- | ----------------------------- | --------------------------------- |
| POST   | `/v1/retrieval/documents`              | `documents:write`             | Ingest a document version (202)   |
| GET    | `/v1/retrieval/documents`              | `documents:read`              | List documents                    |
| GET    | `/v1/retrieval/documents/{documentId}` | `documents:read`              | Document status                   |
| DELETE | `/v1/retrieval/documents/{documentId}` | `documents:write`             | Delete a document and its vectors |
| POST   | `/v1/retrieval/query`                  | `documents:read`              | Semantic search                   |
| POST   | `/v1/retrieval/answer`                 | `documents:read`, `ai:invoke` | Answer with citations             |

Guide: [Retrieval](../guides/retrieval.md).

## Web

| Method | Path             | Scope       | Description                                    |
| ------ | ---------------- | ----------- | ---------------------------------------------- |
| POST   | `/v1/web/search` | `ai:invoke` | Search the web                                 |
| POST   | `/v1/web/fetch`  | `ai:invoke` | Read public pages and PDFs as text, with links |
| POST   | `/v1/web/answer` | `ai:invoke` | Answer from web pages with quoted citations    |

Guide: [Web search and pages](../guides/web.md).

## Jobs

| Method | Path                   | Scope         | Description  |
| ------ | ---------------------- | ------------- | ------------ |
| GET    | `/v1/jobs`             | `jobs:read`   | List jobs    |
| GET    | `/v1/jobs/{id}`        | `jobs:read`   | View a job   |
| POST   | `/v1/jobs/{id}/cancel` | `jobs:manage` | Cancel a job |

Guide: [Background jobs](../guides/background-jobs.md).

## Usage, quotas, billing and audit

| Method | Path                      | Scope            | Description                                                                              |
| ------ | ------------------------- | ---------------- | ---------------------------------------------------------------------------------------- |
| GET    | `/v1/usage/summary`       | `usage:read`     | Aggregates: `from`, `to`, `groupBy`, `customerTenantId`                                  |
| GET    | `/v1/usage/requests`      | `usage:read`     | Recent requests                                                                          |
| GET    | `/v1/usage/requests/{id}` | `usage:read`     | One request with its attempts                                                            |
| GET    | `/v1/quotas`              | `usage:read`     | Quotas and current consumption                                                           |
| PUT    | `/v1/quotas/{day\|month}` | `billing:manage` | Set `{maxRequests, maxTokens, maxConcurrent}`                                            |
| GET    | `/v1/billing-policy`      | `usage:read`     | Billing policy and defaults                                                              |
| PUT    | `/v1/billing-policy`      | `billing:manage` | Requires installation `consoles:manage` as well. Set `{byokPayer, platformManagedPayer}` |
| GET    | `/v1/audit-events`        | `audit:read`     | Audit log                                                                                |

Guide: [Usage, quotas and billing](../guides/usage-quotas-billing.md).

## Admin API

The admin API (`/v1/admin/...`) serves the web console. It accepts only console user sessions,
never API keys: every request needs the session cookie and `x-praetor-admin: 1`, and every change
also needs `x-csrf-token`. Each route requires a
[console permission](scopes-and-permissions.md#console-permissions).

| Area             | Routes                                                                                                                                                                                                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in and self | `POST /auth/login`, `POST /auth/mfa`, `POST /auth/password`, `POST /auth/mfa/enroll[/confirm]`, `GET /auth/session`, `POST /auth/step-up`, `POST /auth/recovery-codes`, `GET /auth/sessions`, `POST /auth/sessions/{id}/revoke`, `POST /auth/logout`, `GET /auth/products` |
| Organizations    | `GET /auth/memberships`, `GET, POST /organizations`                                                                                                                                                                                                                        |
| Users            | `GET, POST /admins`, `PATCH /admins/{id}`, `POST /admins/{id}/{disable,enable,reset-password,reset-mfa,unlock,revoke-sessions}`, `GET /admins/{id}/product-access`, `PUT, DELETE /admins/{id}/product-access/{productId}`                                                  |
| Products         | `GET, POST /products`, `GET /products/{id}`, `PUT /products/{id}/status`                                                                                                                                                                                                   |
| Customers        | `GET, POST /products/{id}/customers`, `PUT /products/{id}/customers/{customerId}/status`                                                                                                                                                                                   |
| Access grants    | `GET, POST /products/{id}/grants`, `DELETE /products/{id}/grants/{grantId}`                                                                                                                                                                                                |
| API keys         | `GET, POST /products/{id}/keys`, `POST /products/{id}/keys/{keyId}/revoke`                                                                                                                                                                                                 |
| Monitoring       | `GET /products/{id}/usage`, `GET /products/{id}/audit-events`, `GET /platform/overview`, `GET /platform/usage`, `GET /platform/audit-events`                                                                                                                               |
| Operations       | `POST /platform/operations/credentials-reconcile`                                                                                                                                                                                                                          |

All paths above are relative to `/v1/admin`. For delegated administration,
select a membership with `x-praetor-organization` on product routes. See
[organization access](../organizations.md) and [administration](../admin.md).

### Product consoles

Console users call the tenant routes above (not `/v1/admin`) to work in a product: with the
session cookie, `x-praetor-admin: 1`, `x-praetor-product: <productId>` and, for changes,
`x-csrf-token`, and **without** an `Authorization` header. The platform applies the user's access
in that product. See [ADR 0021](../adr/0021-console-users-and-product-consoles.md).
