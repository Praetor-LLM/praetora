# Configuration reference

Every variable is validated at startup (`src/config/config.schema.ts`). Errors name the variable,
never its value. `.env.example` has safe placeholders for local development. **Secret** values
must come from the platform's secret store (Render environment) and are never committed, logged
or returned.

The local example binds the API to `127.0.0.1:3000` and selects the fake gateway.
The table lists application defaults when a variable is absent. For the Vite
development server, set `CONSOLE_API_ORIGIN` in the shell running `pnpm console:dev`
to override its proxy target (default `http://localhost:3000`).

| Variable                            | Default                              | Secret | Purpose                                                                                                                           |
| ----------------------------------- | ------------------------------------ | ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                          | `development`                        |        | `development`, `test` or `production`                                                                                             |
| `PLATFORM_ENVIRONMENT`              | `local`                              |        | Environment label (required in production); part of API key format and gateway metadata                                           |
| `HOST`, `PORT`                      | `0.0.0.0`, `3000`                    |        | HTTP listener                                                                                                                     |
| `LOG_LEVEL`                         | `info`                               |        | pino level                                                                                                                        |
| `HTTP_BODY_LIMIT`                   | `1mb`                                |        | Maximum JSON body (413 above)                                                                                                     |
| `READINESS_CHECK_TIMEOUT_MS`        | `2000`                               |        | Per-dependency readiness timeout                                                                                                  |
| `DATABASE_URL`                      | (required except in tests)           | yes    | Runtime role (DML only)                                                                                                           |
| `MIGRATION_DATABASE_URL`            | (migrations only)                    | yes    | Owner role for `db:migrate`                                                                                                       |
| `DATABASE_POOL_MAX`                 | `10`                                 |        | Connections per process                                                                                                           |
| `DATABASE_STATEMENT_TIMEOUT_MS`     | `10000`                              |        | Statement timeout for the runtime role                                                                                            |
| `AUDIT_RETENTION_DAYS`              | `365`                                |        | Audit purge horizon                                                                                                               |
| `ADMIN_ENCRYPTION_KEY`              | (required in production)             | yes    | 32 random bytes, base64 (`openssl rand -base64 32`): encrypts administrators' TOTP seeds and keys recovery-code hashes (ADR 0020) |
| `ADMIN_COOKIE_SECURE`               | `true` in production, else `false`   |        | `Secure`, `__Host-` admin session cookie; must be `true` in production                                                            |
| `ADMIN_SESSION_IDLE_MINUTES`        | `30`                                 |        | Admin session idle timeout                                                                                                        |
| `ADMIN_SESSION_MAX_HOURS`           | `12`                                 |        | Admin session absolute lifetime                                                                                                   |
| `ADMIN_STEP_UP_MINUTES`             | `10`                                 |        | How recent a TOTP check must be for sensitive admin actions                                                                       |
| `ADMIN_LOGIN_MAX_PER_IP`            | `20`                                 |        | Sign-in attempts per client IP per window (per instance)                                                                          |
| `ADMIN_LOGIN_WINDOW_MINUTES`        | `15`                                 |        | Window for the per-IP limit                                                                                                       |
| `ADMIN_LOCKOUT_THRESHOLD`           | `5`                                  |        | Consecutive failures before an account locks                                                                                      |
| `ADMIN_LOCKOUT_MINUTES`             | `15`                                 |        | First lock duration; doubles per further run of failures, up to 24 h                                                              |
| `ADMIN_MFA_ISSUER`                  | `Praetor LLM`                        |        | Name shown in authenticator apps                                                                                                  |
| `TRUST_PROXY_HOPS`                  | `0`                                  |        | Reverse proxies in front of the API, so client IPs come from `X-Forwarded-For`                                                    |
| `AI_GATEWAY`                        | `portkey` in production, else `fake` |        | `portkey`, `litellm` or `fake`; `fake` is refused in production. `render.yaml` sets `litellm`                                     |
| `PORTKEY_BASE_URL`                  | `https://api.portkey.ai/v1`          |        | Managed Portkey                                                                                                                   |
| `PORTKEY_INFERENCE_API_KEY`         | (required for Portkey)               | yes    | Workspace key, completions only                                                                                                   |
| `PORTKEY_PROVISIONING_API_KEY`      | (required for Portkey)               | yes    | Workspace key, `workspace_integrations.*` + `providers.*` only                                                                    |
| `PORTKEY_WORKSPACE_ID`              | (required for Portkey)               |        | The environment's workspace                                                                                                       |
| `PORTKEY_REQUEST_TIMEOUT_MS`        | `300000`                             |        | Upper bound per gateway call                                                                                                      |
| `PORTKEY_STORE_CONTENT`             | `false`                              |        | `false` sends `x-portkey-debug: false` (Portkey keeps no content)                                                                 |
| `LITELLM_BASE_URL`                  | (required for LiteLLM)               |        | The proxy's internal address, e.g. `http://<praetor-litellm host>:4000`                                                           |
| `LITELLM_INFERENCE_API_KEY`         | (required for LiteLLM)               | yes    | Virtual key limited to `llm_api_routes`                                                                                           |
| `LITELLM_PROVISIONING_API_KEY`      | (required for LiteLLM)               | yes    | Key of a proxy-admin user, BYOK lifecycle only                                                                                    |
| `LITELLM_REQUEST_TIMEOUT_MS`        | `300000`                             |        | Upper bound per gateway call                                                                                                      |
| `AI_MAX_ATTEMPTS`                   | `3`                                  |        | Attempts per logical request                                                                                                      |
| `AI_MAX_RETRIES_PER_ROUTE`          | `1`                                  |        | Same-route retries                                                                                                                |
| `AI_RETRY_BASE_DELAY_MS`            | `250`                                |        | Backoff base                                                                                                                      |
| `AI_RETRY_MAX_DELAY_MS`             | `4000`                               |        | Longest backoff / `Retry-After` honoured                                                                                          |
| `AI_ROTATION_GRACE_MS`              | `120000`                             |        | Retry `invalid_credential` once after a rotation                                                                                  |
| `DATA_PLANE_SNAPSHOT_TTL_MS`        | `30000`                              |        | Policy snapshot cache lifetime in the data plane (ADR 0023)                                                                       |
| `DATA_PLANE_SNAPSHOT_WAIT_MS`       | `2000`                               |        | Wait for a snapshot being recompiled before answering 503                                                                         |
| `DATA_PLANE_USAGE_FLUSH_MS`         | `200`                                |        | Usage ledger batch interval                                                                                                       |
| `DATA_PLANE_USAGE_BATCH`            | `100`                                |        | Records per ledger batch                                                                                                          |
| `DATA_PLANE_USAGE_QUEUE_LIMIT`      | `10000`                              |        | Queued records past which new requests get a retryable 503                                                                        |
| `DATA_PLANE_COUNTER_CACHE_MS`       | `1000`                               |        | Reuse of quota counters read from the database                                                                                    |
| `DATA_PLANE_LEASE_TTL_MS`           | `60000`                              |        | Concurrency lease cap; longer requests renew every half                                                                           |
| `DATA_PLANE_LEASE_GRACE_MS`         | `5000`                               |        | Lease grace past the request deadline (crashed processes)                                                                         |
| `SNAPSHOT_COMPILE_POLL_MS`          | `5000`                               |        | Fallback poll for products whose snapshots need recompiling                                                                       |
| `REDACTOR_URL`                      | (off)                                |        | PII redaction sidecar (`praetor-redactor`), e.g. `http://<host>:8080`; unset = rule-based only                                    |
| `REDACTOR_TOKEN`                    | (required with `REDACTOR_URL`)       | yes    | Shared bearer token; the same value as the sidecar's `REDACTOR_TOKEN`                                                             |
| `REDACTOR_TIMEOUT_MS`               | `60000`                              |        | Upper bound per sidecar call (OCR of a scan takes about 4 s per page)                                                             |
| `REDACTION_SCORE_THRESHOLD`         | `0.3`                                |        | Detections scored below this are ignored                                                                                          |
| `REDACTION_MIN_OCR_CONFIDENCE`      | `60`                                 |        | Scanned pages with a lower mean OCR confidence are refused                                                                        |
| `REDACTION_MAX_PAGES`               | `10`                                 |        | Pages OCR'd per image or document part                                                                                            |
| `OTEL_EXPORTER_OTLP_ENDPOINT`       | (off)                                |        | Enables trace/metric export                                                                                                       |
| `OTEL_EXPORTER_OTLP_HEADERS`        | none                                 | yes    | Exporter auth (`key=value,...`)                                                                                                   |
| `OTEL_SERVICE_NAME`                 | `praetor-llm`                        |        | Resource `service.name`                                                                                                           |
| `OTEL_METRIC_EXPORT_INTERVAL_MS`    | `60000`                              |        | Metric export interval                                                                                                            |
| `JOBS_WORKER_CONCURRENCY`           | `2`                                  |        | Parallel jobs per worker process                                                                                                  |
| `JOBS_POLL_INTERVAL_MS`             | `1000`                               |        | Idle poll interval                                                                                                                |
| `JOBS_MAX_PAYLOAD_BYTES`            | `10485760`                           |        | Job payload cap (413)                                                                                                             |
| `JOBS_MAX_QUEUED_PER_PRODUCT`       | `1000`                               |        | Queued jobs per product before enqueue returns 429                                                                                |
| `JOBS_MAX_QUEUED_BYTES_PER_PRODUCT` | `268435456`                          |        | Queued payload bytes per product before enqueue returns 429                                                                       |
| `JOBS_RUN_IN_API`                   | `false`                              |        | Run the worker inside the API                                                                                                     |
| `RETRIEVAL_MAX_CONTENT_BYTES`       | `700000`                             |        | Inline document cap (413); keep `HTTP_BODY_LIMIT` about 1.4× larger for base64                                                    |
| `WEB_FETCH_MAX_PAGES`               | `5`                                  |        | URLs per `POST /v1/web/fetch` request (1–20)                                                                                      |
| `WEB_FETCH_MAX_PAGE_BYTES`          | `5242880`                            |        | Largest page or PDF, also after decompression (up to 20 MiB)                                                                      |
| `WEB_FETCH_PAGE_TIMEOUT_MS`         | `15000`                              |        | Time per page, redirects included                                                                                                 |
| `WEB_FETCH_CONTACT_URL`             | (none)                               |        | Public page about your crawler, added to its User-Agent                                                                           |

## LiteLLM service (`praetor-litellm`)

Only when `AI_GATEWAY=litellm`. These belong to the LiteLLM proxy, not to Praetor LLM
([LiteLLM adapter](../litellm-adapter.md), ADR 0024).

| Variable             | Secret | Purpose                                                                 |
| -------------------- | ------ | ----------------------------------------------------------------------- |
| `DATABASE_URL`       | yes    | Its own Postgres (`praetor-litellm-db`), never `praetor-db`             |
| `LITELLM_MASTER_KEY` | yes    | Root admin key, used only to create the two platform keys               |
| `LITELLM_SALT_KEY`   | yes    | Encrypts stored provider keys. **Never change it** once a key is stored |
| `STORE_MODEL_IN_DB`  |        | `True`: credentials and models are created at runtime                   |
| `DISABLE_ADMIN_UI`   |        | `True`: everything is managed through the API                           |

Never give this service provider keys (`OPENAI_API_KEY` and similar): LiteLLM would fall back to
them when a request's credential cannot be resolved.

## PII redaction service (`praetor-redactor`)

Only when PII redaction is used (ADR 0029, docs/redaction.md). A Render private service built from
`docker/redactor`; locally `pnpm redactor:up`.

| Variable                  | Secret | Purpose                                                                         |
| ------------------------- | ------ | ------------------------------------------------------------------------------- |
| `REDACTOR_TOKEN`          | yes    | Bearer token the API must send; the API's `REDACTOR_TOKEN` holds the same value |
| `PORT`                    |        | `8080`                                                                          |
| `WEB_CONCURRENCY`         |        | `1` on Standard (2 GB); each worker loads its own models (about 1.1 GB)         |
| `REGEX_TIMEOUT_SECONDS`   |        | `1` (image default): per-pattern regex timeout; a timeout refuses the request   |
| `REDACTOR_MAX_BODY_BYTES` |        | `41943040` (default): request size cap (413)                                    |
| `REDACTOR_SPACY_MODELS`   |        | Optional `lang=model` overrides; only `en` and `de` are served                  |
