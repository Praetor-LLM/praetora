# Usage ledger contract (record version 1)

The data plane is the only writer of the usage ledger. It appends one record per finished logical
AI request. Billing, reports, quota views and the control plane's followers only read it
(ADR 0023, ADR 0007).

- **Source of truth for the record:** `src/data-plane/contracts/usage-record.ts`
  (`usageRecordSchema`, `USAGE_RECORD_VERSION`).
- **Writer:** `PostgresUsageLedger` (`src/data-plane/adapters/`).
- **Readers:** `UsageLedgerRepository`, `QuotaService` (`src/usage/`), and
  `CredentialRejectionFollower` (`src/policy-snapshots/`).

## Record

One record per logical request, emitted once it has finished. Fields map to `ai_requests` columns
in snake_case. `attempts` map to `ai_attempts` rows.

| Field                                                       | Meaning                                                                                                           |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `recordVersion`                                             | `1`. Stored in `ai_requests.record_version` (`0` marks rows from before ADR 0023)                                 |
| `id`                                                        | Platform `requestId` (UUID), also the gateway trace ID                                                            |
| `productTenantId`, `customerTenantId`                       | Trusted owner scope (from the key and validated claims)                                                           |
| `resourceType`, `resourceId`                                | Resource scope, both or neither                                                                                   |
| `actorId`, `apiKeyId`, `correlationId`                      | Attribution; the actor is asserted by the product and never authorizes                                            |
| `idempotencyKey`, `requestHash`                             | Caller key, and SHA-256 of the canonical request body (content is never kept)                                     |
| `capability`, `capabilityVersion`                           | e.g. `text.generate`, `1`                                                                                         |
| `promptName`, `promptVersion`                               | Pinned prompt template, if any                                                                                    |
| `personalData`                                              | The caller marked the request as containing personal data (optional, absent = false; `ai_requests.personal_data`) |
| `environment`, `billingPeriod`                              | Platform environment; UTC month of `startedAt`, `YYYY-MM`                                                         |
| `status`, `errorCode`                                       | `succeeded` or `failed`; AI error code without the `ai_` prefix                                                   |
| `modelId`, `provider`                                       | Final route; null when no attempt was made                                                                        |
| `credentialId`, `credentialMode`                            | Credential of the final route                                                                                     |
| `credentialOwnerCustomerId`                                 | Owner of that credential (null: the product)                                                                      |
| `payer`                                                     | From the scope snapshot's `payers` for the credential mode                                                        |
| `usageSource`, `inputTokens`, `outputTokens`, `totalTokens` | Usage of the successful attempt (`unavailable` for failures)                                                      |
| `latencyMs`, `startedAt`, `completedAt`                     |                                                                                                                   |
| `rejectedCredentialId`, `rejectedCredentialOwnerCustomerId` | The provider rejected this credential and the request gave up on it                                               |
| `attempts[]`                                                | Every gateway attempt: number, model, provider, credential, outcome, duration, usage, provider request ID, start  |

Records never carry prompts, inputs, outputs, provider error bodies or secrets.

## Writing

- The engine calls `record()`, which never waits for the database. Records are queued in memory
  and written in batches: every `DATA_PLANE_USAGE_FLUSH_MS` (200 ms), or at once when
  `DATA_PLANE_USAGE_BATCH` (100) records are waiting.
- Each batch is one transaction. It runs `insert … on conflict (id) do nothing` into
  `ai_requests`. Only for rows actually inserted, it adds the attempts to `ai_attempts` and the
  increments to `usage_counters`. A retried batch therefore never double-counts.
- Failed batches are retried with backoff. When the queue holds `DATA_PLANE_USAGE_QUEUE_LIMIT`
  records, new requests are refused (`503 service_unavailable`, retryable) before any provider
  call.
- On shutdown the queue is flushed. Records still queued when a process crashes are lost: this is
  the documented price of an asynchronous ledger.
- After a batch that contains credential rejections, the writer sends
  `NOTIFY praetor_usage_flushed, '{"v":1}'`. The control plane then marks those credentials
  invalid, unless they changed after the request started.

## Append-only

`ai_requests` and `ai_attempts` reject `UPDATE` (triggers `ai_requests_append_only` and
`ai_attempts_append_only`, migration 0015). Rows are
only inserted, and deleted only by retention.

`ai_requests` accepts final rows only: `record_version = 0` or `status in ('succeeded',
'failed')`.

## Counters

`usage_counters(product_tenant_id, customer_key, window, window_start, requests, tokens)` holds
consumption per quota window:

- `window` is `day` or `month`, starting at UTC midnight or the first of the month.
- `customer_key` is `''` for the product-wide total, or the customer tenant ID.

Each record adds one request and its tokens to the product total and, for a customer, to the
customer's counter. Tokens are summed over attempts, with the same rule as reports: a missing
total counts as input + output.

## Idempotency claims

`ai_idempotency_keys(product_tenant_id, customer_key, resource_key, idempotency_key)` → `request_id`,
`request_hash`. The data plane inserts the claim before calling any provider, in the same
transaction as the concurrency lease when the scope has a limit. A second request with the same key
in the same exact scope is refused with `409 ai_duplicate_request`, whether or not its body
matches, and takes no lease.

## Concurrency leases

`ai_inflight_leases(request_id, product_tenant_id, customer_key, started_at, expires_at)` holds one
row per running request in a scope with a concurrency limit (`customer_key ''`: a product-level
request). It is not part of the ledger and not versioned with it: rows live only while their
request runs.

- **Admit:** in one transaction, `pg_advisory_xact_lock(hashtextextended('praetor.lease:' ||
scope, 0))` for each limited level, product (`<product>`) before customer
  (`<product>/<customer>`); count live rows (`expires_at > now()`) of the product, or of the
  customer; insert a row with `expires_at = now() + ttl` if under the limit.
- **Release:** delete the row when the request ends. **Renew:** move `expires_at` for requests
  that outlive the TTL cap.
- Expired rows never count; they are deleted when a scope is refused.

Another data-plane implementation must use the same lock keys and counting rule, so processes in
different languages share one limit.

## Compatibility

- Adding an optional field (a nullable column) is compatible.
- Anything else requires a new `recordVersion`, and readers must handle every version still
  present in the table.
