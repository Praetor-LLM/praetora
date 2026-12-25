# Lightweight SLOs and alerts

Targets for a small team, built only on telemetry that exists (docs/observability.md). These are
internal objectives, not contractual SLAs, and they imply no compliance certification.

## SLOs (28-day windows)

| SLO                                  | Indicator (metric)                                                                                                                                                                              | Target           |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| API availability                     | Ready-check success and non-5xx share of HTTP responses (logs/uptime check on `/health/ready`)                                                                                                  | 99.5 %           |
| AI request success (platform-caused) | `ai.requests` with `outcome` not in {`validation`, `policy_denied`, `quota_exceeded`, `credential_unavailable`, `invalid_credential`, `duplicate_request`, `cancelled`} and not `unknown` ÷ all | 99 %             |
| AI request latency (`text.generate`) | p95 of `ai.request.duration` excluding provider time-outs                                                                                                                                       | < 20 s           |
| Job freshness                        | `jobs.queue.oldest_age` below 5 minutes                                                                                                                                                         | 99 % of the time |

Provider-side failures (`rate_limited`, `provider_transient`, `timeout`) are tracked but
attributed to the provider when `ai.attempts` shows the same pattern across tenants.

## Alerts

| Alert                        | Condition (sustained 10 min unless stated)                                                        | Runbook                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| API not ready                | `/health/ready` failing for 3 consecutive checks                                                  | docs/runbooks/elevated-error-rates.md                               |
| Elevated platform errors     | `ai.requests{outcome="unknown"}` > 1 % of requests                                                | docs/runbooks/elevated-error-rates.md                               |
| Provider/gateway degradation | `ai.attempts{outcome=~"provider_transient\|timeout"}` > 10 % for a provider, or fallbacks > 5/min | docs/runbooks/provider-gateway-outage.md                            |
| Rate limiting                | `ai.attempts{outcome="rate_limited"}` > 5 % for a provider                                        | docs/runbooks/provider-gateway-outage.md                            |
| Credential failures          | `credentials.failures` > 0 (provisioning); `invalid_credential` spike                             | docs/runbooks/invalid-revoked-credentials.md                        |
| Quota spike                  | `ai.quota.rejections` > 20/min                                                                    | docs/runbooks/quota-spikes.md                                       |
| Stuck jobs                   | `jobs.queue.oldest_age` > 15 min, or `jobs.completed{outcome="failed"}` spike                     | docs/runbooks/stuck-jobs.md                                         |
| Usage reconciliation         | `requestsWithoutUsage` > 2 % of a day's succeeded requests                                        | docs/runbooks/usage-reconciliation-mismatch.md                      |
| Suspected exposure           | Any report or anomaly indicating cross-tenant data                                                | docs/runbooks/suspected-cross-tenant-exposure.md (page immediately) |

Send alerts to the on-call channel. Every alert names its runbook.
