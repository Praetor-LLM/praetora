# Usage, quotas and billing

The platform keeps its own **usage ledger** of every AI request and attempt, lets you cap usage
with **quotas**, records **who pays** for each request, and writes an **audit log** of every
change. None of these store prompts or output.

| Task                | Endpoint                        | Scope                                                |
| ------------------- | ------------------------------- | ---------------------------------------------------- |
| Usage summary       | `GET /v1/usage/summary`         | `usage:read`                                         |
| Request history     | `GET /v1/usage/requests[/{id}]` | `usage:read`                                         |
| View quotas         | `GET /v1/quotas`                | `usage:read`                                         |
| Set quotas          | `PUT /v1/quotas/{day\|month}`   | `billing:manage`                                     |
| View billing policy | `GET /v1/billing-policy`        | `usage:read`                                         |
| Set billing policy  | `PUT /v1/billing-policy`        | `billing:manage` plus installation `consoles:manage` |
| Audit log           | `GET /v1/audit-events`          | `audit:read`                                         |

## Usage reports

```bash
GET /v1/usage/summary?from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z&groupBy=model,status
```

```json
{
  "from": "2026-12-01T00:00:00Z",
  "to": "2027-01-01T00:00:00Z",
  "groupBy": ["model", "status"],
  "rows": [
    {
      "group": { "model": "openai/gpt-4o-mini", "status": "succeeded" },
      "requests": 3,
      "succeeded": 3,
      "failed": 0,
      "attempts": 3,
      "inputTokens": 95,
      "outputTokens": 36,
      "totalTokens": 131,
      "attemptsWithoutUsage": 0
    }
  ],
  "requestsWithoutUsage": 0
}
```

- `from` and `to` are ISO timestamps, at most 366 days apart.
- `groupBy` takes up to four of: `capability`, `model`, `provider`, `credentialMode`, `payer`,
  `billingPeriod`, `customer`, `status`.
- **Requests** count once per logical request. **Tokens** add up every attempt, including
  retries and fallbacks, because the provider billed them.
- Missing data stays visible: `attemptsWithoutUsage` and `requestsWithoutUsage` count calls whose
  provider reported no usage. The platform never invents numbers, and reports no cost until it
  has a verified price source.

`GET /v1/usage/requests?limit=50` lists recent requests; `GET /v1/usage/requests/{requestId}`
shows one request with every attempt.

[Web requests](web.md) use no tokens. They carry `units` instead, such as `{"searches": 1, "results": 8}`
or `{"pages": 3, "pages_ok": 2}`. A web answer appears as up to three requests with the same correlation ID.
The console shows these counts as **Web usage** in a request's details.

### Reporting across customers

By default you see your exact scope. A product-level caller can add `customerTenantId=<id>` (one
customer) or `customerTenantId=*` (all customers), which requires an
[access grant](../concepts/tenancy.md#access-grants) for `usage:read`.

## Quotas

Quotas cap usage per product (all its customers together) or per customer, per UTC `day` or
`month`. They apply whoever pays, including BYOK.

```bash
curl -s -X PUT https://praetor.example.com/v1/quotas/day \
  -H "Authorization: Bearer $PRAETOR_API_KEY" -H "x-customer-tenant-id: globex" \
  -H "Content-Type: application/json" \
  -d '{"maxRequests":1000,"maxTokens":2000000,"maxConcurrent":10}'
```

```json
{
  "quotas": [
    {
      "window": "day",
      "level": "customer",
      "windowStart": "2026-12-10T00:00:00.000Z",
      "windowEnd": "2026-12-11T00:00:00.000Z",
      "maxRequests": 1000,
      "maxTokens": 2000000,
      "maxConcurrent": 10,
      "requests": 8,
      "tokens": 170,
      "concurrent": 2
    }
  ]
}
```

| Limit           | Counts                                     |
| --------------- | ------------------------------------------ |
| `maxRequests`   | Logical requests started in the window     |
| `maxTokens`     | Total tokens of all attempts in the window |
| `maxConcurrent` | Requests running now, across all instances |

- Set a limit to `null` to remove it; all `null` removes the quota.
- A request over a limit fails with `429 ai_quota_exceeded` before any provider call, with
  `Retry-After` pointing at the window reset.
- Request and token limits are slightly soft: requests on other instances and usage not yet written (up to about
  200 ms) can pass the check together, and the request that crosses the token limit completes.
  Concurrency limits are exact across instances.
- `concurrent` in the report is the number of requests running now at that level (counted
  only when the level has a concurrency limit; otherwise 0).

## Who pays

Only an installation console manager can change payer policy. A product API key can
manage quotas with the appropriate scope. New organizations default to
`product_tenant` for platform-managed credentials. Before assigning costs to the
platform, the operator must also enable organization funding. The example below
uses the standalone defaults.

Every request records a **payer**, resolved from the billing policy for the credential's mode:

| Payer             | Meaning                                                             |
| ----------------- | ------------------------------------------------------------------- |
| `provider_direct` | The key owner's provider account is billed directly (BYOK default)  |
| `customer_tenant` | Usage is attributed to the customer                                 |
| `product_tenant`  | The product absorbs the cost                                        |
| `platform`        | The platform absorbs the cost (standalone platform-managed default) |

```bash
PUT /v1/billing-policy
{ "byokPayer": "customer_tenant", "platformManagedPayer": null }
```

```json
{
  "level": "customer",
  "policy": { "byokPayer": "customer_tenant", "platformManagedPayer": null },
  "defaults": { "customer_byok": "provider_direct", "platform_managed": "platform" }
}
```

Resolution order: customer policy, then product policy, then the platform default. `null`
inherits. Group usage by `payer` to compare usage by responsible party.

## Audit log

Every change made through the API or the console is recorded, without secrets or content:

```bash
GET /v1/audit-events?limit=3
```

```json
{
  "events": [
    {
      "action": "model_policy.updated",
      "targetType": "model_policy",
      "outcome": "success",
      "actorId": null,
      "apiKeyId": "c1233d18d6f894c482a8369b",
      "correlationId": "cf79fb78-8763-488d-bb12-0e5149f60b5d",
      "metadata": { "catalog_version": "2026-10-25.1" },
      "occurredAt": "2026-12-10T16:22:45.991Z"
    }
  ]
}
```

Events include `credential.*`, `prompt.version_*`, `model_policy.updated`,
`billing_policy.updated`, quota changes, and changes made by platform users. Changes made from a
product console show `actorId: "user:<username>"` and no API key. Audit events are append-only and
kept for `AUDIT_RETENTION_DAYS` (365 by default).

## In the web console

The product console has **Usage** (summary, grouping and the request ledger with attempts),
**Quotas**, **Billing policy** and **Audit log** pages. Platform users with `monitoring:read` also
see usage across all products on **Home**.

## Learn more

- [Usage ledger internals](../usage-ledger.md) and
  [Resilient inference › Quotas](../resilient-inference.md#quotas)
