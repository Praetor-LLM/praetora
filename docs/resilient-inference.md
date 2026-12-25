# Resilient inference, quotas and idempotency

How a logical AI request survives provider trouble without unbounded work, duplicate usage or
crossing tenant boundaries (ADR 0023). Code: `src/data-plane/core/inference-engine.ts`,
`src/data-plane/core/retry-policy.ts`, `src/usage/quotas/` (limits and reports).

## Request flow

```text
validate request, prompt, input size ─▶ authorize capability ─▶ route (snapshot) ─▶ quotas
  ─▶ idempotency claim ─▶ attempt ─┬─ success ─▶ output schema check ─▶ usage record (async)
                                   └─ failure ─▶ decide: retry same route | fallback | stop
```

Everything before "attempt" happens without any provider call. When the request has finished,
one record with every attempt is queued for the batched ledger writer, which appends it to
`ai_requests` and `ai_attempts` (docs/usage-ledger.md).

## Deadlines and cancellation

- One **overall deadline** per request: `timeoutMs` from the request, else the capability
  default, capped by the capability maximum (`text.generate`: 60 s default, 300 s max;
  `text.embed`: 30 s / 120 s). It bounds routing, every attempt and every backoff sleep.
- Each gateway call gets the same signal, so a hanging provider is abandoned at the deadline
  (`ai_timeout`, 504). Tests assert that a 1 s deadline finishes in under 2.5 s.
- A client disconnect on `POST /v1/ai/invoke` aborts the signal (`ai_cancelled`, 408, recorded
  in the ledger).
- The gateway HTTP client also has its own upper bound: `PORTKEY_REQUEST_TIMEOUT_MS` or
  `LITELLM_REQUEST_TIMEOUT_MS`. With LiteLLM, the proxy's own retries are off, so every retry is
  one the platform decided (ADR 0024).

## Retries and fallbacks

Configurable and bounded (environment variables, defaults in brackets):

| Setting                    | Default | Meaning                                                                   |
| -------------------------- | ------- | ------------------------------------------------------------------------- |
| `AI_MAX_ATTEMPTS`          | 3       | Hard cap on gateway attempts per logical request (1–6)                    |
| `AI_MAX_RETRIES_PER_ROUTE` | 1       | Retries of the same model and credential before falling back              |
| `AI_RETRY_BASE_DELAY_MS`   | 250     | Exponential backoff base, with full jitter                                |
| `AI_RETRY_MAX_DELAY_MS`    | 4000    | Longest wait; a longer provider `Retry-After` skips to a fallback         |
| `AI_ROTATION_GRACE_MS`     | 120000  | Window after a key rotation in which `invalid_credential` is retried once |

| Failure (`AiError.code`)                                                                                                | Same route                                       | Fallback | Notes                                                                |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------- | -------------------------------------------------------------------- |
| `rate_limited`, `timeout`, `provider_transient`                                                                         | retry (backoff / `Retry-After`)                  | yes      | A wait longer than the max or the remaining deadline skips the retry |
| `invalid_credential`                                                                                                    | retry once only within the rotation grace window | yes      | Otherwise the credential is marked `invalid` (docs/credentials.md)   |
| `output_invalid`                                                                                                        | no                                               | no       | Fails closed; the attempt's token usage is still recorded            |
| `validation`, `policy_denied`, `provider_permanent`, `credential_unavailable`, `quota_exceeded`, `cancelled`, `unknown` | no                                               | no       |                                                                      |

**Fallbacks are policy, never improvisation:**

- They come only from `fallbackModels` in the effective model policy (docs/model-policy.md),
  in order.
- They apply only to default-routed requests. A requested model is never replaced.
- Each fallback model must be in the effective allowlist, support the capability (and
  structured output if requested), and have a usable credential in the caller's own scope, or
  the product credential if `credentialFallback: product`. Models without one are skipped.
  Another tenant's credential is never used.
- When fallbacks run out, the last error is returned.

Circuit breaking is not implemented: no infrastructure or evidence justifies it yet. Revisit if
provider incidents show repeated wasted attempts.

## Quotas

Platform quotas apply whoever pays (ADR 0006). They are set per product (counting all its
customers) or per customer, for a `day` or `month` window (UTC):

| Limit           | Counted from                                                                      |
| --------------- | --------------------------------------------------------------------------------- |
| `maxRequests`   | recorded requests in the window (`usage_counters`) plus this process's in-flight  |
| `maxTokens`     | total tokens of all attempts in the window (`usage_counters`)                     |
| `maxConcurrent` | requests running now, across every instance (live leases in `ai_inflight_leases`) |

- `GET /v1/quotas` (`usage:read`) shows the quotas that apply to the caller and current
  consumption.
- `PUT /v1/quotas/{day|month}` (`billing:manage`) sets limits at the caller's level. All
  `null` removes the quota. Changes are audited.
- Over-limit requests fail with **`ai_quota_exceeded`** (HTTP 429) before any provider call.
  `retryAfterMs` / `Retry-After` points at the window reset (1 s for concurrency).
- **Concurrency** is one shared count in PostgreSQL. A request in a scope with `maxConcurrent`
  takes a lease at admission: under a transaction-level advisory lock on the scope, it counts the
  live leases and inserts its own, or is refused. The lease is deleted when the request ends
  (including errors and client disconnects). It expires at the deadline plus
  `DATA_PLANE_LEASE_GRACE_MS` (5 s), capped at `DATA_PLANE_LEASE_TTL_MS` (60 s); longer requests
  renew it every half cap. Expired leases (a crashed process) do not count. Scopes without a limit
  skip the step.
- Request and token limits come from the scope snapshot and counts from `usage_counters`, so they
  hold across instances once records are flushed (200 ms by default). They are soft by the
  requests in flight on other instances and the unflushed queue. Tokens are counted after the
  fact, so the request that crosses the token limit completes.

## Idempotency

- `idempotencyKey` (optional, `ID_PATTERN`) is unique per exact owner scope (product, customer,
  resource).
- The first request with a key claims it (`ai_idempotency_keys`) before any provider call and is
  executed and recorded. A repeat with the same key:
  - is **not executed again**: no provider call and no second `ai_requests` row;
  - returns **`ai_duplicate_request`** (HTTP 409). The message carries the original
    `requestId`, which you can read with `GET /v1/usage/requests/{id}` once it has finished.
  - With a different request body (compared by SHA-256 hash), the error says the key was used
    for a different request.
- The original output is **not replayed**: the platform does not store model output (privacy
  by default). Clients that need the output again should keep it from the first response.
- The ledger writer inserts each request once (`on conflict do nothing` on its ID), and adds
  attempts and counters only for rows it inserted, so a retried batch never double-counts.

## Error normalization

All failures reach products as `ai_<code>` with a safe message, `retryable` and optional
`retryAfterMs` (docs/ai-contracts.md). Provider bodies, keys and internal configuration are never
included. Logs carry request ID, codes, attempt count and duration only.
