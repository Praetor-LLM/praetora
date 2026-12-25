# Portkey gateway adapter

The first `GatewayAdapter` (ADR 0004/0005). Code: `src/gateway/portkey/`. Nothing outside
`src/gateway/` may import it (ESLint boundary). Consumers inject `GATEWAY_ADAPTER`.

## Components

| File                                | Role                                                                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `portkey-gateway-adapter.ts`        | Inference: chat completions and embeddings, response/usage normalization, `AiError` mapping                                  |
| `portkey-admin-client.ts`           | Control plane: Integrations + Providers for one environment workspace                                                        |
| `portkey-credential-provisioner.ts` | `CredentialProvisioner` for BYOK: integration → workspace access → provider, idempotent per credential (docs/credentials.md) |
| `portkey-http.ts`                   | `fetch`-based client: timeout + cancellation, response size limit, no redirects, header names                                |
| `../gateway.module.ts`              | Binds `GATEWAY_ADAPTER` from `AI_GATEWAY` (`portkey` in production, `fake` elsewhere)                                        |

No Portkey SDK is used: Node's `fetch` covers the few endpoints we need and keeps the dependency
surface small (ADR 0008). No Virtual Keys endpoints, headers or config fields are used anywhere.

## Configuration

| Variable                       | Purpose                                                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `AI_GATEWAY`                   | `portkey` or `fake`. Defaults to `portkey` in production, where `fake` is refused                           |
| `PORTKEY_BASE_URL`             | Default `https://api.portkey.ai/v1` (managed Portkey; region still open)                                    |
| `PORTKEY_INFERENCE_API_KEY`    | Workspace service key limited to completion APIs. Required for `portkey`                                    |
| `PORTKEY_PROVISIONING_API_KEY` | Workspace service key with `workspace_integrations.*` and `providers.*` only (BYOK). Required for `portkey` |
| `PORTKEY_WORKSPACE_ID`         | The environment's Portkey workspace. Required for `portkey`                                                 |
| `PORTKEY_REQUEST_TIMEOUT_MS`   | Upper bound per gateway call (default 300000); engine deadlines apply first                                 |

The key is held in a `Secret` wrapper: it serializes, stringifies and inspects as `[REDACTED]`
and is revealed only when the request header is built. The provisioning key is a
separate workspace service key; the organisation Admin API key is never used at runtime.

## Supported operations and API assumptions

Verified **2026-10-25** against Portkey's own sources on GitHub:

- Docs: `github.com/Portkey-AI/docs-core` — `api-reference/inference-api/headers.mdx`,
  `api-reference/inference-api/error-codes.mdx`, `product/observability/metadata.mdx`.
- OpenAPI: `github.com/Portkey-AI/openapi` `openapi.yaml`.
- Gateway: `github.com/Portkey-AI/gateway` `src/globals.ts`, `src/handlers/handlerUtils.ts`,
  `src/middlewares/requestValidator/index.ts`.

### Inference

| Operation  | Call                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------- |
| Chat       | `POST /chat/completions` `{model: "@{provider_slug}/{model}", messages, max_tokens?, temperature?, response_format?}` |
| Embeddings | `POST /embeddings` `{model: "@{provider_slug}/{model}", input: string[]}`                                             |

- `route.credential.gatewayReference` is the Portkey **provider slug** (validated against
  `^[A-Za-z0-9_-]+$`). The platform model ID `<provider>/<model>` supplies the model name; the
  upstream provider is fixed by the slug.
- Structured output sends `response_format: {type: "json_schema", json_schema: {name, schema, strict: true}}`;
  the content is parsed as JSON (schema enforcement is in the data plane).
- Portkey-side retries, fallbacks, caching and configs are **not** used; retries and fallbacks
  belong to the platform.

### Headers

| Header               | Value                                                              | Status   |
| -------------------- | ------------------------------------------------------------------ | -------- |
| `x-portkey-api-key`  | Inference key (`Secret`)                                           | verified |
| `x-portkey-trace-id` | Platform request ID (all attempts of one logical request share it) | verified |
| `x-portkey-metadata` | JSON of string values ≤128 chars (below)                           | verified |

The provider is selected with the `@provider-slug/model` form in the body, so the
`x-portkey-provider` header (verified to exist, accepts `@provider-slug`) is not needed. The
legacy `x-portkey-virtual-key` is never sent. Metadata keys: `request_id`, `correlation_id`,
`product_tenant_id`, `customer_tenant_id` (when present), `capability`, `environment`,
`attempt`. Never prompts, names, emails or `_user`.

### Control plane (`PortkeyAdminClient`)

| Operation            | Call                                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------------------- |
| Create integration   | `POST /integrations` `{name, slug, ai_provider_id, key, workspace_id}` → `{id, slug}`                       |
| Rotate key           | `PUT /integrations/{slug}` `{key}`                                                                          |
| Read                 | `GET /integrations/{slug}` → we keep `status` and the last four of `masked_key` only                        |
| Delete integration   | `DELETE /integrations/{slug}`                                                                               |
| Enable for workspace | `PUT /integrations/{slug}/workspaces` `{workspaces: [{id, enabled: true}], create_default_provider: false}` |
| Create provider      | `POST /providers` `{name, slug, integration_id: <integration slug>, workspace_id}` → `{id, slug}`           |
| Delete provider      | `DELETE /providers/{slug}?workspace_id=`                                                                    |

Corrections found while verifying: providers are deleted **by slug** (earlier notes said ID), and
`create_default_provider` **defaults to true** on workspace enablement, so we disable it and
create our own provider with a deterministic slug. HTTP 429 is retried with bounded backoff (3
attempts, `Retry-After` honoured, capped at 10 s); other failures map to
`PortkeyAdminError.kind` (`unauthorized`, `not_found`, `conflict`, `invalid`, `rate_limited`,
`unavailable`, `malformed`). Errors name the operation, kind and status only.

## Error mapping

| Upstream                                                  | `AiError.code`                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------- |
| 401/403 passed through from the provider                  | `invalid_credential`                                           |
| 401/403 raised by Portkey itself (platform key or scopes) | `unknown` (platform misconfiguration; never "update your key") |
| 412 budget exhausted, 446 guardrail denied (Portkey)      | `policy_denied`                                                |
| 429                                                       | `rate_limited` (keeps `retry-after-ms` / `Retry-After`)        |
| 408, 504, client timeout, `AbortSignal.timeout`           | `timeout`                                                      |
| other 5xx, network failure                                | `provider_transient`                                           |
| other 4xx, malformed/non-JSON/oversized 2xx               | `provider_permanent`                                           |
| caller abort                                              | `cancelled`                                                    |

Portkey-originated errors are recognised by the `x-portkey-gateway-exception: true` header or a
`{"status": "failure"}` body (gateway source); provider errors are passed through. 246
(guardrail failed, request succeeded) is a 2xx and treated as success. Response bodies are never
kept in errors: provider error bodies can echo input or keys.

**No validation call:** keys are not validated before activation. An invalid customer
key surfaces on first inference as `invalid_credential`, which the API returns as HTTP 422 asking
the product to update its provider key.

## Tests

- `portkey-gateway-adapter.spec.ts` runs the shared `describeGatewayAdapterContract()` suite and
  adapter-specific cases against `test/support/portkey-stub-server.ts`, a local HTTP stand-in
  built from the documented response shapes. No network.
- `portkey-admin-client.spec.ts` covers request bodies, 429 retry/backoff, error kinds and key
  redaction against the same stub.

### Live tests

Opt-in, never part of `pnpm check`. They create resources named `praetor-live-<random>`, delete
them afterwards, spend a few tokens, and print no secrets.

```bash
PORTKEY_LIVE=1 \
PORTKEY_LIVE_WORKSPACE_ID=... \
PORTKEY_LIVE_PROVISIONING_API_KEY=...   # workspace service key: workspace_integrations.*, providers.*
PORTKEY_LIVE_INFERENCE_API_KEY=...      # workspace service key: completions only
PORTKEY_LIVE_PROVIDER_KEY=...           # a real provider key (e.g. OpenAI) for the test integration
PORTKEY_LIVE_PROVIDER_KEY_ROTATED=...   # optional second key; enables the rotation test
PORTKEY_LIVE_AI_PROVIDER=openai PORTKEY_LIVE_MODEL=openai/gpt-4o-mini \
pnpm test:live
```

| Test                                                 | Proves                                                                                  |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Inference key refused on admin endpoints             | Completion-only key cannot provision (least privilege)                                  |
| BYOK lifecycle + one inference call                  | Workspace provisioning key suffices without the org admin key; adapter works end to end |
| Rejected provider key                                | Provider 401 maps to `invalid_credential`                                               |
| In-flight requests during `PUT /integrations/{slug}` | Rotation does not break requests already in flight                                      |

**Status:** not yet run; it needs a Portkey workspace and keys. Until the rotation test
passes, rotation is treated as non-atomic (the platform retries once on `invalid_credential` right
after a rotation). The Portkey-vs-provider 401 distinction is derived from the open-source
gateway and should be confirmed by the live run.

## Open questions

- Portkey region / data residency (ADR 0012).
- Free-plan quotas (request volume, log retention) before production traffic.
- Disabling prompt/response logging in the platform workspaces.
