# Quota spikes

**Signals:** `ai.quota.rejections` rising; products report `ai_quota_exceeded` (429).

## Confirm

1. Find the tenant. With the product's key: `GET /v1/quotas` shows the limits and current
   consumption at each level. `GET /v1/usage/summary?groupBy=customer&customerTenantId=*` shows
   who is consuming (needs a grant).
2. Tell a legitimate burst (a new customer, a batch job) from abuse or a runaway loop. Look for
   repeated identical requests from one actor or API key in `GET /v1/usage/requests`.

## Mitigate

- **Legitimate:** the product (`billing:manage`) raises the limit: `PUT /v1/quotas/{day|month}`.
- **Runaway client:** lower the customer's limit or `maxConcurrent`. Revoke a leaked platform
  API key with `key:revoke`, which is immediate.
- **Concurrency limits** reset as requests finish. They are one shared count across instances
  (live rows in `ai_inflight_leases`; `concurrent` in `GET /v1/quotas`). After a data-plane
  crash, its requests hold their slots until their leases expire: at most
  `DATA_PLANE_LEASE_TTL_MS` + `DATA_PLANE_LEASE_GRACE_MS` (65 s by default).

## Follow up

Quotas are soft by up to the number of simultaneous callers. If that matters for a tenant, see
[quotas](../resilient-inference.md).
