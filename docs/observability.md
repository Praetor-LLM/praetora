# Observability and PII minimization

How to diagnose the platform without exposing prompts, documents, credentials or personal data
(ADR 0008). Code: `src/observability/`.

## Signals

| Signal          | Source                                                                        | Destination                                   |
| --------------- | ----------------------------------------------------------------------------- | --------------------------------------------- |
| Logs            | pino (JSON) with redaction paths and serializers that drop headers and bodies | stdout (Render log stream)                    |
| Traces          | OpenTelemetry API, explicit spans (`ai.request`, `ai.attempt`, `ai.stream`)   | OTLP/HTTP when configured                     |
| Metrics         | OpenTelemetry API counters and histograms                                     | OTLP/HTTP when configured                     |
| Usage and audit | The platform's own ledger and audit tables (docs/usage-ledger.md)             | PostgreSQL, `/v1/usage/*`, `/v1/audit-events` |

Configuration:

- `OTEL_EXPORTER_OTLP_ENDPOINT` enables export. Without it, telemetry is a no-op, which is fine
  for local development and tests.
- `OTEL_EXPORTER_OTLP_HEADERS` holds exporter authentication. It is a secret: kept in a `Secret`
  wrapper and never logged.
- `OTEL_SERVICE_NAME` (default `praetor-llm`) and `OTEL_METRIC_EXPORT_INTERVAL_MS` (default 60 s).

See [Connect optional monitoring](operations/monitoring.md) for a self-hosted setup.
The API, worker and separate data plane export independently. Each process generates
its own service instance ID.

There is **no auto-instrumentation**. HTTP and database auto-instrumentation record URLs, headers
and SQL statements. Spans are created explicitly, and their attributes pass an allowlist
(`SPAN_ATTRIBUTES` in `src/observability/telemetry/telemetry.ts`).

## Correlation

```text
consumer request (x-request-id → correlationId)
  └─ ai.request span   ai.request_id = platform requestId = ledger ai_requests.id
       ├─ ai.attempt   ai.attempt = 1, ai.model, ai.provider, ai.outcome, ai.provider_request_id
       └─ ai.attempt   ai.attempt = 2 …
            ├─ Portkey: x-portkey-trace-id = requestId; x-portkey-metadata.attempt = n
            └─ LiteLLM: x-litellm-trace-id = requestId (no metadata)
```

- Log lines written inside a span carry `trace_id` and `span_id` (pino mixin).
- Error responses carry `correlationId`.
- To follow one request: from the product's `x-request-id`, find the `ai.request` span (or the
  ledger row by `correlation_id`), then its attempts. In Portkey, search logs by trace ID =
  `requestId`. LiteLLM receives the same ID as `x-litellm-trace-id`; its message logging is off,
  so use the `praetor-litellm` service logs and spend logs around the attempt's time.
- Tests assert this chain end to end with an in-memory exporter (`test/telemetry.e2e-spec.ts`).

## Metrics

| Metric                                                                         | Type                    | Attributes                     | Answers                                                                                        |
| ------------------------------------------------------------------------------ | ----------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `ai.requests`                                                                  | counter                 | `capability`, `outcome`        | Volume and error rate by code                                                                  |
| `ai.request.duration`                                                          | histogram (ms)          | `capability`, `outcome`        | Latency (p50/p95/p99)                                                                          |
| `ai.attempts`                                                                  | counter                 | `provider`, `model`, `outcome` | Provider health, rate limits (`outcome=rate_limited`)                                          |
| `ai.retries`                                                                   | counter                 | `reason`                       | Retry pressure                                                                                 |
| `ai.fallbacks`                                                                 | counter                 | `reason`                       | Fallback frequency                                                                             |
| `ai.tokens`                                                                    | counter                 | `provider`, `model`, `kind`    | Token usage where reported                                                                     |
| `ai.redactions`                                                                | counter                 | `outcome`, `engine`            | PII redaction volume, failures and rule-fallback use (ADR 0029)                                |
| `web.pages`                                                                    | counter                 | `outcome`                      | Web pages fetched and why pages could not be read (ADR 0032)                                   |
| `ai.redaction.entities`                                                        | counter                 | `entity_type`                  | Entities replaced, by type (never values)                                                      |
| `ai.quota.rejections`                                                          | counter                 | `kind`                         | Quota spikes                                                                                   |
| `credentials.failures`                                                         | counter                 | `operation`, `kind`            | Credential lifecycle failures                                                                  |
| `data_plane.stage.duration`                                                    | histogram (ms)          | `route`, `stage`               | Time per stage: auth, snapshot, quota, dispatch, redaction, gateway, backoff, usage (ADR 0023) |
| `data_plane.overhead`                                                          | histogram (ms)          | `route`, `outcome`             | Platform overhead (wall time minus gateway wait, redaction and backoff); p99 is the Go trigger |
| `usage.flushes`, `usage.queue.rejections`                                      | counter                 | `outcome`                      | Ledger writer health; rejections mean the usage queue was full                                 |
| `jobs.completed`, `jobs.duration`, `jobs.queue.depth`, `jobs.queue.oldest_age` | counter/histogram/gauge | `type`, `outcome`/`state`      | Queue health                                                                                   |

Metric attributes are low-cardinality. They never include tenant, request, user or credential
IDs: per-tenant usage comes from the ledger (`GET /v1/usage/summary`), not metrics.

### Runtime and latency metrics

Durations and ages are in milliseconds. For latency, compare p50, p95 and p99.
Buckets for request and stage timing extend to 120 seconds.

| Metric                                                           | Interpretation                                                                                                   |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `http.request.duration`                                          | Count and latency by registered route pattern and status. No raw URLs.                                           |
| `data_plane.active`                                              | In-flight invoke and stream requests, including authorization                                                    |
| `ai.stream.first_text`                                           | Time from controller entry to the first nonempty text delta ready to write                                       |
| `ai.stream.ends`                                                 | Opened public streams ending in done, error or cancellation                                                      |
| `ai.stream.output_rate`                                          | Reported output tokens per second over a successful public stream, including startup                             |
| `ai.attempt.duration`                                            | Attempt time by provider, model and outcome, including stream consumption                                        |
| `gateway.reported.duration`                                      | Optional LiteLLM overhead and upstream timings from numeric response headers. Stream headers cover opening only. |
| `snapshot.lookups`                                               | Key and scope cache hits and misses                                                                              |
| `db.pool`                                                        | Active, idle, waiting and maximum connections sampled at collection                                              |
| `db.client.duration`                                             | Pool acquisition including connection setup, or query round trip including client queueing                       |
| `usage.queue.depth`, `usage.queue.oldest_age`, `usage.write_lag` | Pending records, oldest pending age and age of the first record at batch commit                                  |
| `process.cpu.time`, `process.memory`, `process.event_loop.p99`   | CPU seconds, RSS and heap used in bytes, event-loop delay per collection interval                                |
| `telemetry.export.failures`                                      | Failed OTLP batches by signal, visible when export succeeds again                                                |

The public `ai.stream` span covers the full stream. For streams, `data_plane.overhead` stops at header preparation. Check stream ends
for later failures. Gateway timings cannot establish what a direct request would
have taken. Use [paired benchmarks](guides/performance.md) for that comparison.

## Redaction and minimization

| Data                                                         | Logs                                             | Traces / metrics     | Gateway (Portkey or LiteLLM)                                                                                                                                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prompts, documents, outputs, variables                       | never                                            | never                | sent for inference only; **not stored**: `x-portkey-debug: false` ("DO NOT TRACK") unless `PORTKEY_STORE_CONTENT=true`; LiteLLM: message logging off, prompts not kept in spend logs (`docker/litellm/config.yaml`) |
| Provider keys, platform API keys, auth headers, gateway keys | never (redaction paths, `Secret`)                | never                | provider keys live in Portkey integrations or LiteLLM credentials (encrypted with `LITELLM_SALT_KEY`)                                                                                                               |
| Tenant IDs (opaque)                                          | yes                                              | span attributes only | Portkey: `x-portkey-metadata` (opaque IDs only); LiteLLM: none                                                                                                                                                      |
| PII redaction mapping (ADR 0029)                             | never                                            | never (counts only)  | never: only the redacted request is sent                                                                                                                                                                            |
| End-user identity / PII                                      | `actorId` only if the product sends an opaque ID | no                   | no (`_user` is never sent)                                                                                                                                                                                          |

Automated tests:

- **Spans:** the attribute allowlist is enforced; no prompt, key, bearer token or validation
  message appears in any span (`test/telemetry.e2e-spec.ts`).
- **Logs:** `test/credentials.e2e-spec.ts` and `test/prompts.e2e-spec.ts` capture all log
  output and assert no keys or content. `logger-options.spec.ts` covers the redaction paths.
- **Metrics:** no tenant identifiers in metric attributes.
- **Portkey:** the `x-portkey-debug: false` header is sent by default (adapter spec).
- **LiteLLM:** only `Authorization` and `x-litellm-trace-id` are sent, with no tenant IDs
  (adapter spec).

## Retention and access

| Data                       | Retention                                                                                           | Access                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Application logs           | Render log retention for the plan; ship to Cloud Logging if longer is needed (≤30 days recommended) | Platform operators only                                       |
| Traces                     | Backend default; recommended ≤14 days                                                               | Platform operators only                                       |
| Metrics                    | Backend default; recommended 13 months for trends                                                   | Platform operators                                            |
| Usage ledger, audit events | PostgreSQL; audit purged after `AUDIT_RETENTION_DAYS` (default 365)                                 | Tenants through the scoped API; operators                     |
| Portkey logs               | Metrics only (content not stored); Portkey plan retention                                           | Portkey workspace members; keep membership to operators       |
| LiteLLM spend logs         | Rows in `praetor-litellm-db` (model, tokens, timing; no prompts); no retention set in `config.yaml` | Holders of the LiteLLM master key or database; operators only |

Telemetry backends must not be shared with consuming products. Tenants see their own data only
through the platform API.

## Platform vs gateway telemetry

The platform ledger is the source of truth for usage and audit (ADR 0007). Gateway analytics
cover the gateway hop only and know nothing of our tenant hierarchy or payer policy.

| Question                               | Use                                                                                                                                                                           |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How much did customer X use?           | `GET /v1/usage/summary` (ledger)                                                                                                                                              |
| Why did request R fail?                | Ledger row and attempts, plus trace `ai.request_id = R`; then the gateway log by trace ID                                                                                     |
| Is provider P degraded?                | `ai.attempts{provider=P,outcome!=success}`; gateway dashboard or logs to confirm                                                                                              |
| Ledger and gateway token counts differ | Compare by trace ID. Attempts with `usage_source=unavailable` have no platform count; the gateway may have one. Retries are separate gateway requests with the same trace ID. |
