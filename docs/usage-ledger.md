# Usage ledger, payer attribution and audit

The platform's own record of AI usage, independent of gateway (Portkey or LiteLLM) analytics (ADR 0006,
ADR 0007, ADR 0023). Writer: `src/data-plane/adapters/postgres-usage-ledger.ts`. Readers:
`src/usage/`. The ledger never stores prompts, inputs or outputs.

## Schema

| Table              | One row per                                      | Key facts                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_requests`      | logical AI request                               | Trusted owner scope, actor, API key, correlation ID, capability and version, pinned prompt, environment, billing period (UTC `YYYY-MM`), status, error code, final model/provider, credential mode and owner, payer, attempt count, usage of the successful attempt, cost with provenance, latency, whether PII was redacted and counts per entity type (ADR 0029, never values), unit counts of a web operation (ADR 0032) |
| `ai_attempts`      | gateway attempt (retries and fallbacks included) | Request ID, attempt number, model, provider, credential, outcome (`success` or an `AiError` code), duration, usage with source, provider request ID                                                                                                                                                                                                                                                                         |
| `billing_policies` | product or customer                              | Payer for BYOK usage and for platform-managed usage; NULL inherits                                                                                                                                                                                                                                                                                                                                                          |

### Lifecycle (ADR 0023)

The data plane writes the ledger; everything in `src/usage/` only reads it. The record format,
writer settings and compatibility rules are a versioned contract:
[docs/contracts/usage-ledger.md](contracts/usage-ledger.md).

1. **Admission.** With an `idempotencyKey`, the data plane claims the key in
   `ai_idempotency_keys` before any provider call. A second request with the same key in the same
   scope gets `409 ai_duplicate_request`. In a scope with a concurrency limit, the same
   transaction takes a concurrency lease (`ai_inflight_leases`, docs/resilient-inference.md).
   These are the only synchronous writes on the request path.
2. **Record.** When the request has finished, the engine hands one record (final status, routing,
   payer, usage, latency and every attempt) to the batched writer. The writer appends the
   `ai_requests` row, its `ai_attempts` rows and the `usage_counters` increments in one
   transaction, outside the request path.
3. **Never updated.** Both tables reject `UPDATE`. There is no `in_progress` state: a request is
   visible in reports once its batch is flushed (200 ms by default).

Validation and routing failures after authorization are recorded as `failed` with zero attempts
and the error code. Records still queued when a process crashes are lost.

### Counting without double-counting

- **Request counts** come from `ai_requests`: one per logical request, however many attempts.
- **Token usage** in reports is the sum over `ai_attempts`. Retries and fallbacks that consumed
  tokens are accounted for, because the provider billed them.
- **Total tokens** per attempt is the reported or derived `total_tokens`
  (docs/ai-contracts.md). Attempts stored without one, such as older embeddings records,
  count as input + output. Reports and token quotas use the same rule, so `totalTokens` equals
  `inputTokens + outputTokens` across embedding, generation and retrieval traffic.
- `ai_requests.usage` holds the successful attempt's usage only. It is a subset of the
  attempts' sum, never added to it.

### Usage and cost provenance

- Each usage row carries `usage_source`:
  - `provider_reported`
  - `gateway_reported`
  - `platform_estimate`
  - `unavailable`
- Counts are stored only when someone reported them (`normalizeUsage`).
- `cost_micros`, `cost_currency` and `cost_source` are all set or all NULL (a check
  constraint). The gateway does not report cost today and the platform has no price list, so
  cost is NULL: **no cost is fabricated**.
- Reports return `attemptsWithoutUsage` and `requestsWithoutUsage`, so missing data is visible
  rather than counted as zero.

## Payer (ADR 0006)

The payer comes from the **billing policy for the credential's mode**, not from the credential
alone. The policy is compiled into the scope's policy snapshot (`payers`), and the data plane
applies it per request:

| Order        | Source                                                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1            | customer billing policy (customer callers)                                                                                                                                                      |
| 2            | product billing policy                                                                                                                                                                          |
| 3 (defaults) | `customer_byok` → `provider_direct`. For `platform_managed`, use `platform` only for the built-in `default` organization with funding enabled. Other organizations default to `product_tenant`. |

`provider_direct` means the credential owner's provider account is billed by the provider
directly. With BYOK that is generally the customer, subject to provider terms. Platform quotas
still apply.

The ledger records `credential_mode`, the credential owner (`credential_owner_customer_id`, NULL
for a product credential) and `payer` independently.

## API

| Method and path                                          | Scope            | Notes                                                                                            |
| -------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------ |
| `GET /v1/usage/summary?from&to&groupBy&customerTenantId` | `usage:read`     | Aggregates for a period of at most 366 days                                                      |
| `GET /v1/usage/requests?limit&before`                    | `usage:read`     | Recent logical requests in the caller's exact scope                                              |
| `GET /v1/usage/requests/{id}`                            | `usage:read`     | One request with its attempts and `redaction` counts                                             |
| `GET /v1/billing-policy`                                 | `usage:read`     | The caller level's policy and platform defaults                                                  |
| `PUT /v1/billing-policy`                                 | `billing:manage` | Also requires installation `consoles:manage`. See [payer policy](guides/usage-quotas-billing.md) |
| `GET /v1/audit-events?limit&before`                      | `audit:read`     | The caller's exact scope                                                                         |

`groupBy` takes up to four of `capability`, `model`, `provider`, `credentialMode`, `payer`,
`billingPeriod`, `customer` and `status`.

**Report scope:**

- Default: the caller's exact scope.
- A product-level caller can pass `customerTenantId=<id>` to report on one customer, which
  requires an explicit `AccessGrant` covering `usage:read` for that customer.
- A product-level caller can pass `customerTenantId=*` to report on all customers, which
  requires a grant targeting `*`.
- Hierarchy alone grants nothing. A missing grant looks like a missing customer (404).

## Reconciliation with the gateway

Gateway analytics are for debugging and cross-checking, never the accounting source.

- The platform `requestId` is sent as the trace ID: `x-portkey-trace-id` with metadata
  (`request_id`, `attempt`, opaque tenant IDs) for Portkey, `x-litellm-trace-id` alone for
  LiteLLM (no metadata is sent).
- To investigate a discrepancy:
  1. List requests with `usage_source = 'unavailable'` (`requestsWithoutUsage` in the summary).
  2. Look up their trace IDs in Portkey's logs, or the matching rows in LiteLLM's spend logs
     (`LiteLLM_SpendLogs`; lookup by trace ID not verified yet).
  3. Compare per-attempt token counts.
- Late usage reported by the gateway is not written back automatically. Neither gateway offers a
  per-request usage webhook we have verified. Because the ledger is append-only, a backfill would
  need a new, versioned correction record rather than an update of `ai_attempts`.

## Audit

Audit events are tenant-scoped and secret-free: metadata keys that look like secrets or content
are rejected outright by `AuditEventRepository`. Events written today:

- credentials: `credential.created`, `credential.rotated`, `credential.disabled`,
  `credential.enabled`, `credential.deleted`, `credential.marked_invalid`;
- policies and prompts: `model_policy.updated`, `billing_policy.updated`,
  `prompt.version_created`, `prompt.version_activated`, `prompt.version_retired`, and the
  quota events;
- operator CLI actions.

Read them with `GET /v1/audit-events` (`audit:read`).

## Retention

Ledger rows are operational and billing records with no content. Retention follows the
deployment's backup policy until a purge job is defined (docs/operations).
