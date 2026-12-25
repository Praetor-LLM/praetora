# Runbooks

Each runbook says how to confirm the problem, what to do now, and how to follow up. They rely on
implemented signals only (docs/observability.md) and the operator CLI. Never paste secrets,
prompts or customer content into incident channels: use request IDs, job IDs and correlation IDs.

| Runbook                                                               | Trigger                                                                  |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [Provider or gateway outage](provider-gateway-outage.md)              | Transient errors, timeouts or rate limits from a provider or the gateway |
| [Invalid or revoked credentials](invalid-revoked-credentials.md)      | `invalid_credential` spikes, credentials stuck or failing provisioning   |
| [Quota spikes](quota-spikes.md)                                       | Many `quota_exceeded` rejections                                         |
| [Elevated error rates](elevated-error-rates.md)                       | 5xx, `unknown` outcomes, readiness failing                               |
| [Stuck jobs](stuck-jobs.md)                                           | Queue age growing, jobs not finishing                                    |
| [Usage reconciliation mismatch](usage-reconciliation-mismatch.md)     | Ledger and gateway disagree; usage missing                               |
| [Suspected cross-tenant exposure](suspected-cross-tenant-exposure.md) | Any sign one tenant saw another's data                                   |
