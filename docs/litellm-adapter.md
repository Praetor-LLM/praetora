# LiteLLM gateway adapter

The second `GatewayAdapter` (ADR 0024), next to Portkey (ADR 0005). Code: `src/gateway/litellm/`.
Nothing outside `src/gateway/` may import it (ESLint boundary). Consumers inject `GATEWAY_ADAPTER`
and `CREDENTIAL_PROVISIONER`. Public contracts are unchanged: products see no difference.

## Components

| File                                | Role                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| `litellm-gateway-adapter.ts`        | Inference: chat (and streaming) and embeddings, usage normalization, `AiError` mapping         |
| `litellm-admin-client.ts`           | Management: named credentials and database-stored wildcard models                              |
| `litellm-credential-provisioner.ts` | `CredentialProvisioner` for BYOK, idempotent per credential (docs/credentials.md)              |
| `litellm-http.ts`                   | `fetch`-based client: timeout + cancellation, response size limit, no redirects                |
| `../gateway.module.ts`              | Binds the adapter and provisioner from `AI_GATEWAY` (`portkey`, `litellm` or `fake`)           |
| `docker/litellm/`                   | Configuration and key setup for the official image; a Dockerfile for hosts without file mounts |

No LiteLLM SDK is used. The proxy runs as its own service (`praetor-litellm` in `render.yaml`).

## Configuration

Praetor LLM (`praetor-api` and `praetor-worker`):

| Variable                       | Purpose                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------- |
| `AI_GATEWAY`                   | `litellm` to use this adapter (`portkey` stays the production default if unset) |
| `LITELLM_BASE_URL`             | The proxy, e.g. `http://<praetor-litellm internal host>:4000`. Required         |
| `LITELLM_INFERENCE_API_KEY`    | Virtual key limited to the LLM API routes. Required                             |
| `LITELLM_PROVISIONING_API_KEY` | Key of a proxy-admin user, for the BYOK lifecycle only. Required                |
| `LITELLM_REQUEST_TIMEOUT_MS`   | Upper bound per gateway call (default 300000); engine deadlines apply first     |

Both keys are held in `Secret` wrappers and revealed only when the `Authorization` header is built.

The LiteLLM service (`praetor-litellm`):

| Variable             | Purpose                                                                       |
| -------------------- | ----------------------------------------------------------------------------- |
| `DATABASE_URL`       | Its own database and user, which may share the platform's PostgreSQL instance |
| `LITELLM_MASTER_KEY` | Root admin key, `sk-` followed by random text. Setup only                     |
| `LITELLM_SALT_KEY`   | Encrypts stored provider keys. **Never change it** once a key is stored       |
| `STORE_MODEL_IN_DB`  | `True`: models and credentials are created at runtime                         |
| `DISABLE_ADMIN_UI`   | `True`: the platform manages everything through the API                       |

The service must **not** have provider keys in its environment (`OPENAI_API_KEY` and similar). If a
request's credential cannot be resolved, LiteLLM would otherwise fall back to such a key.

`docker/litellm/config.yaml` turns off proxy retries (`num_retries: 0`) and cooldowns, keeps
prompts out of spend logs and turns off message logging. Every model the platform creates also
sets `max_retries: 0`. Retries and fallbacks belong to the platform.

## Setting up an environment

1. Deploy the blueprint. Render creates `praetor-litellm-db` and the private service
   `praetor-litellm`, and asks for `LITELLM_MASTER_KEY` and `LITELLM_SALT_KEY`. Generate each with
   `echo "sk-$(openssl rand -hex 32)"` and keep a copy of the salt key with your other secrets.
2. Open a Shell on `praetor-litellm` in the Render dashboard and create the two keys. Run each
   command with `$LITELLM_MASTER_KEY` available (it is in the service's environment).

   The inference key, limited to the LLM API routes:

   ```bash
   curl -s -X POST http://localhost:4000/key/generate -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'Content-Type: application/json' -d '{"key_alias": "praetor-inference", "models": ["all-proxy-models"], "allowed_routes": ["llm_api_routes"]}'
   ```

   The provisioning key, for a proxy-admin user (LiteLLM requires that role to attach a stored
   credential to a model):

   ```bash
   curl -s -X POST http://localhost:4000/user/new -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'Content-Type: application/json' -d '{"user_alias": "praetor-provisioning", "user_role": "proxy_admin"}'
   ```

   Each response contains a `key`. Copy it straight into the next step; do not paste it anywhere
   else.

3. On `praetor-api` and `praetor-worker`, set `LITELLM_INFERENCE_API_KEY`,
   `LITELLM_PROVISIONING_API_KEY` and `LITELLM_BASE_URL` (`http://` + the internal address shown on
   the `praetor-litellm` page + `:4000`). `AI_GATEWAY` is already `litellm` in the blueprint.
4. Customers (re-)enter their provider keys through `POST /v1/credentials`. Keys stored in Portkey
   cannot be moved: the platform never held them.

Locally, `pnpm local:env` and `pnpm litellm:up` run the same official image with its own database in
Docker Compose (`docker-compose.litellm.yml`) and create both keys with
`docker/litellm/bootstrap-keys.py`, which uses caller-chosen key values from `.env`
(docs/getting-started/installation.md). Use that script for local setups only.

## Supported operations and API assumptions

Verified **2026-12-11** against the LiteLLM source at release v1.113.2 (commit
`ef776b97d4c4ceca1b03216800cffe9f94bb18a3`). Files: `litellm/proxy/credential_endpoints/endpoints.py`,
`litellm/proxy/management_endpoints/model_management_endpoints.py`,
`litellm/proxy/proxy_server.py`, `litellm/proxy/common_request_processing.py`,
`litellm/proxy/common_utils/openai_error_payload.py`, `litellm/proxy/_types.py`,
`litellm/litellm_core_utils/pattern_match_deployments.py`.

### Inference

| Operation  | Call                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| Chat       | `POST /chat/completions` `{model: "{reference}/{model}", messages, max_tokens?, temperature?, response_format?}` |
| Streaming  | The same with `stream: true, stream_options: {include_usage: true}`                                              |
| Embeddings | `POST /embeddings` `{model: "{reference}/{model}", input: string[]}`                                             |

- `route.credential.gatewayReference` is the wildcard model group `cred-<credentialId>`
  (validated against `^[A-Za-z0-9_-]+$`). The platform model ID `<provider>/<model>` supplies the
  model name; the provider and key are fixed by the model group.
- Headers: `Authorization: Bearer <inference key>` and `x-litellm-trace-id: <platform request
ID>`. Nothing else is sent: no tenant IDs, no body `metadata` (nothing in the proxy needs it, and
  whether every provider integration drops it is unverified), no `user`, no client-side `api_key`
  or `api_base`.
- Structured output sends `response_format: {type: "json_schema", json_schema: {name, schema, strict: true}}`;
  LiteLLM translates it for Anthropic, Gemini and Mistral.

### Management (`LiteLlmAdminClient`)

| Operation         | Call                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create credential | `POST /credentials` `{credential_name, credential_values: {api_key}, credential_info: {custom_llm_provider}}` → 409 if the name exists                    |
| Rotate key        | `PATCH /credentials/{name}` `{credential_info: {}, credential_values: {api_key}}`                                                                         |
| Key hint          | `GET /credentials/by_name/{name}` → `api_key` masked as `ab****yz`; we keep the last two characters                                                       |
| Delete credential | `DELETE /credentials/{name}` → 404 if absent                                                                                                              |
| Create model      | `POST /model/new` `{model_name: "{ref}/*", litellm_params: {model: "{provider}/*", litellm_credential_name: ref, max_retries: 0}, model_info: {id: ref}}` |
| Model exists      | `GET /v1/model/info?litellm_model_id={ref}` → 400 if absent                                                                                               |
| Delete model      | `POST /model/delete` `{id: ref}`                                                                                                                          |

Provider mapping: `openai` → `openai`, `anthropic` → `anthropic`, `google` → `gemini` (Google AI
Studio keys), `mistral` → `mistral`.

Notes found while verifying:

- The credential endpoints are marked "[BETA]" in the source. Re-verify them on every upgrade.
- A duplicate `model_info.id` is not reported distinctly (HTTP 500), so provisioning checks
  whether the model exists before creating it.
- A model's `litellm_credential_name` is resolved on every call, so a rotated key applies to the
  next request on this (single) instance. With several instances, models reach the others by a
  30-second poll unless Redis is added (ADR 0024).
- Model reads never return any part of the key; only credential reads return a masked value.

## Error mapping

| Upstream                                                                               | `AiError.code`                                                                         |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 401/403 passed through from the provider                                               | `invalid_credential`                                                                   |
| 401/403 raised by LiteLLM itself (`auth_error`, `expired_key`, `*_access_denied`, ...) | `unknown` (platform misconfiguration)                                                  |
| `budget_exceeded` (only if budgets are configured; they are not)                       | `policy_denied`                                                                        |
| 429                                                                                    | `rate_limited` (keeps `retry-after-ms` / `Retry-After`, also `llm_provider-` prefixed) |
| 408, 504, client timeout, `AbortSignal.timeout`                                        | `timeout`                                                                              |
| other 5xx, network failure                                                             | `provider_transient`                                                                   |
| other 4xx (including an unknown model group), malformed/non-JSON/oversized 2xx         | `provider_permanent`                                                                   |
| `{"error": {...}}` event inside a started stream                                       | mapped by its `code` (the HTTP status) as above                                        |
| caller abort                                                                           | `cancelled`                                                                            |

A failure after a stream has started arrives as an `{"error": ...}` event followed by `[DONE]`
(`common_request_processing.py`). The adapter raises it; it is never treated as the end of the
answer. Response bodies are never kept in errors: provider error bodies can echo input or keys.

## Tests

- `litellm-gateway-adapter.spec.ts` runs the shared `describeGatewayAdapterContract()` suite and
  adapter-specific cases (requests, headers, errors, streaming, mid-stream errors, connection
  reuse, secret safety) against `test/support/litellm-stub-server.ts`, a local stand-in built from
  the response shapes in LiteLLM's source. No network.
- `litellm-credential-provisioner.spec.ts` covers the BYOK lifecycle, idempotent retries, 429
  backoff, error kinds and key redaction against the same stub.
- `../gateway.module.spec.ts` checks which adapter each `AI_GATEWAY` value binds.

- `scripts/smoke/run.mjs` runs in CI against the real, pinned LiteLLM image with a stub provider:
  create a credential, call, rotate, call again and delete. It checks which key the provider
  received each time.

**Not yet verified:** rotation while requests are in flight, and the exact name of the forwarded
`Retry-After` header.

## Open questions

- Render plans and region for `praetor-litellm` and `praetor-litellm-db` (blueprint defaults:
  `starter`, `basic-256mb`, Frankfurt).
- Backups for `praetor-litellm-db`: losing it loses every stored customer key (customers would
  re-enter them; the platform holds no copy).
- Checked on 2026-12-11 against a real LiteLLM v1.113.2 proxy (the local Docker Compose setup),
  without a reachable provider: the key permissions (inference key refused on management routes),
  BYOK create, rotate and delete through the platform API, and wildcard routing for models
  created at runtime (`cred-<id>/<model>` reached the OpenAI client, with no retries or
  fallbacks).
- Still to confirm with a real provider: a successful completion and its usage, credential
  rotation while requests are in flight, the `Retry-After` header name on provider 429s, and
  whether spend-log rows can be found by `x-litellm-trace-id`.
- If LiteLLM loses a stored credential (for example its database is reset), invoking returns
  `ai_provider_permanent` rather than a credential error, and rotation fails rather than
  re-creating it. Delete and re-create the credential.

## Web search

A `brave` or `tavily` credential is one LiteLLM search tool (`/search_tools`) named `cred-<id>`, not a
named credential with a wildcard model. Searches call `POST /v1/search/cred-<id>`, which the inference
key's `llm_api_routes` already allows. Shapes were read from v1.113.2 source and have not been run
against a live vendor ([ADR 0032](adr/0032-web-search-fetch-and-answers.md)).
