# AI contracts, capability registry and gateway adapters

Provider-neutral contracts that consuming products and platform modules depend on, instead of
Portkey or provider SDKs (ADR 0004). Code: `src/ai/contracts/`, `src/data-plane/`,
`src/gateway/`.

## Layers

```text
product ── HTTP (/v1/ai/*) ──▶ InferenceEngine.invoke | stream(ctx, scopeSnapshot, request)
                                  │ 1. validate request (strict schema) + capability input schema
                                  │ 2. authorize capability scope from the trusted context
                                  │ 3. resolveRoute(snapshot, capability, requestedModel) → GatewayRoute
                                  │ 4. quotas (snapshot limits, ledger counters)
                                  │ 5. GatewayClient.invoke | stream(invocation, signal)  (Portkey / fake)
                                  │ 6. UsageLedger.record(record)  (async, batched)
                                  ▼
                             AIResponse | AiError  ──▶  stable HTTP mapping (error envelope)
```

- **The data plane** (`src/data-plane/`, ADR 0023) serves `/v1/ai/*`. It resolves the caller from
  the API key snapshot and applies the compiled scope snapshot
  ([docs/contracts/policy-snapshots.md](contracts/policy-snapshots.md)). Identity, tenant scope
  and gateway metadata come only from the key and validated claims.
- **`resolveRoute`** (`src/data-plane/core/inference-engine.ts`, rules in `docs/model-policy.md`)
  chooses the model and credential from the snapshot. It throws `policy_denied` rather than
  silently swapping a requested model.
- **`AiService`** (`src/ai/ai.service.ts`) runs the same engine in-process for control-plane
  callers (retrieval, jobs, the console Playground), with the caller's scope snapshot.
- **`GatewayAdapter`** (port) is the only place that knows a gateway. Portkey types, headers, IDs
  and error bodies stay in `src/gateway/portkey/`, and LiteLLM's in
  `src/gateway/litellm/` (ADR 0024), both enforced by lint.
- **`FakeGatewayAdapter`** is deterministic and makes no network calls. Tests and local
  development use it.

## Request (v1)

```json
{
  "capability": "text.generate",
  "capabilityVersion": 1,
  "model": "openai/gpt-4o-mini",
  "input": {
    "messages": [
      { "role": "system", "content": "You are concise." },
      { "role": "user", "content": "Summarize: ..." }
    ],
    "maxOutputTokens": 300,
    "temperature": 0.2
  },
  "responseFormat": { "type": "json_schema", "name": "summary", "schema": { "type": "object" } },
  "timeoutMs": 30000,
  "idempotencyKey": "req-2026-10-25-0001",
  "metadata": { "feature": "summaries" }
}
```

| Field                      | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capability`               | yes      | e.g. `text.generate`, `text.embed` (see discovery)                                                                                                                                                                                                                                                                                                                                                                    |
| `capabilityVersion`        | no       | Defaults to the newest non-deprecated version                                                                                                                                                                                                                                                                                                                                                                         |
| `model`                    | no       | Platform model ID `<provider>/<model>`. Subject to model policy. Portkey forms such as `@slug/model` are rejected                                                                                                                                                                                                                                                                                                     |
| `prompt`                   | no       | `{name, version, variables}`: pin a stored prompt version; the template supplies the messages (docs/prompts.md)                                                                                                                                                                                                                                                                                                       |
| `input`                    | yes      | Validated by the capability's own input schema                                                                                                                                                                                                                                                                                                                                                                        |
| `input.messages[].content` | yes      | A string, or a list of parts: `{type:'text',text}`, `{type:'image',mediaType,data}` (png, jpeg, webp, gif) or `{type:'document',mediaType:'application/pdf',data}`. `data` is base64 with no `data:` prefix; URLs are not accepted. At most 10 image/document parts. The model must have `image_input` / `document_input` (see `GET /v1/models`). Size is bounded by `HTTP_BODY_LIMIT`. Not available with streaming. |
| `input.reasoning`          | no       | `text.generate` only: `{effort: 'low' \| 'medium' \| 'high'}`, how much the model thinks before answering. Omit for the provider's default. Refused with `ai_validation` unless the model offers that effort. Thinking tokens count toward `maxOutputTokens`.                                                                                                                                                         |
| `dataClass`                | no       | `'personal'` states the request contains personal data (ADR 0027). Requires the product's `personalDataMode` and a model whose data handling is verified; otherwise `ai_policy_denied`. The request is flagged in the usage ledger; no content is recorded.                                                                                                                                                           |
| `redaction`                | no       | `{enabled?, entities?, language?, documentMode?, restore?}`: replace PII with `[[TYPE_N]]` placeholders before the gateway (ADR 0029, docs/redaction.md). Needs the product policy's `redaction.mode` to be `allowed` or `required`; under `required` it applies without this field. `text.generate` only.                                                                                                            |
| `responseFormat`           | no       | `text` or `json_schema` (structured output; capability and model must support it). Output is validated server-side                                                                                                                                                                                                                                                                                                    |
| `timeoutMs`                | no       | 1 000–300 000 ms, capped by the capability's maximum                                                                                                                                                                                                                                                                                                                                                                  |
| `idempotencyKey`           | no       | Deduplicates retries of one logical request (docs/resilient-inference.md)                                                                                                                                                                                                                                                                                                                                             |
| `metadata`                 | no       | ≤16 product labels for the product's own reporting. **Never sent to the gateway**                                                                                                                                                                                                                                                                                                                                     |

**Strict object:** any other field is rejected (`ai_validation`). That includes
`productTenantId`, `customerTenantId`, scopes and credential IDs: request fields cannot override
trusted identity. No field is Portkey-specific (tested).

`text.embed` input: `{ "texts": ["...", "..."] }` (1–256 texts).

## Response

```json
{
  "requestId": "6f1c2c58-…",
  "correlationId": "client-abc-123",
  "capability": { "id": "text.generate", "version": 1 },
  "model": { "id": "openai/gpt-4o-mini", "provider": "openai" },
  "output": { "type": "text", "text": "…" },
  "usage": { "source": "provider_reported", "inputTokens": 120, "outputTokens": 48, "totalTokens": 168 },
  "attempts": [
    {
      "attemptNumber": 1,
      "modelId": "openai/gpt-4o-mini",
      "outcome": "success",
      "durationMs": 812,
      "usage": { "source": "provider_reported", "inputTokens": 120, "outputTokens": 48, "totalTokens": 168 },
      "providerRequestId": "…"
    }
  ]
}
```

- **`output`:** `{type:'text', text}`, `{type:'json', value}` or
  `{type:'embeddings', dimensions, vectors}`.
- **`finishReason` and `truncated`:** `finishReason` is `stop`, `length` or `other` when the provider reports
  why it stopped. `truncated` is `true` when it was `length`: the output hit the output token cap, which
  also covers any thinking tokens, so raise `maxOutputTokens`. Structured output cut off this way fails
  with `ai_output_truncated` instead of a generic provider error.
- **`usage.reasoningTokens`:** thinking tokens, when the provider reports them separately; they are included in `outputTokens`.
- **`usage`:** counts are present only when reported. `source` is one of `provider_reported`,
  `gateway_reported`, `platform_estimate` or `unavailable`. Invalid counts (negative,
  fractional, non-numeric) are dropped. When no total is reported, `totalTokens` is derived: input +
  output when both are known, or the input count for embeddings, which produce no output tokens
  . Usage is never invented.
- **`attempts`:** one entry per gateway call. Retries and fallbacks add attempts; the
  logical request counts once (ADR 0007).
- **`redaction`:** present when redaction applied: `{applied, engine, language, documentMode?, entities, restored?, unresolved?}` with counts by entity type only (docs/redaction.md).
- **No secrets:** responses never include secrets, credential references, gateway configuration
  or provider error bodies.

## Errors

Adapters throw `AiError(code)`, and the HTTP edge maps it with `AiHttpException` into the standard
envelope. The error code is `ai_<code>`.

| `AiError.code`           | HTTP | `error.code`                | Retryable | Typical cause                                                                                                   |
| ------------------------ | ---- | --------------------------- | --------- | --------------------------------------------------------------------------------------------------------------- |
| `validation`             | 400  | `ai_validation`             | no        | Bad request/input, unknown capability, model lacks capability                                                   |
| `policy_denied`          | 403  | `ai_policy_denied`          | no        | Missing scope, model not allowed, quota                                                                         |
| `invalid_credential`     | 422  | `ai_invalid_credential`     | no        | Provider rejected the key. The product should ask the customer to **update the provider key**                   |
| `credential_unavailable` | 422  | `ai_credential_unavailable` | no        | No active credential for the model's provider (none configured, disabled or invalid, and no permitted fallback) |
| `rate_limited`           | 429  | `ai_rate_limited`           | yes       | Provider throttling; `retryAfterMs` + `Retry-After` header when known                                           |
| `timeout`                | 504  | `ai_timeout`                | yes       | Deadline exceeded                                                                                               |
| `provider_transient`     | 502  | `ai_provider_transient`     | yes       | Upstream 5xx/network                                                                                            |
| `provider_permanent`     | 502  | `ai_provider_permanent`     | no        | Upstream rejected the request                                                                                   |
| `cancelled`              | 408  | `ai_cancelled`              | no        | Caller aborted                                                                                                  |
| `redaction_unsupported`  | 422  | `ai_redaction_unsupported`  | no        | Redaction cannot be applied (low OCR confidence, unreadable scan, too many pages, embeddings) (ADR 0029)        |
| `redaction_failed`       | 503  | `ai_redaction_failed`       | yes       | PII detection failed or is unavailable; nothing was sent to the model (ADR 0029)                                |
| `unknown`                | 500  | `ai_unknown`                | no        | Unclassified failure, with a generic message                                                                    |

Example:

```json
{
  "error": {
    "code": "ai_rate_limited",
    "message": "The provider is rate limiting requests; retry later",
    "retryable": true,
    "retryAfterMs": 2000,
    "correlationId": "client-abc-123"
  }
}
```

Gateway HTTP statuses map through `aiErrorFromHttpStatus()`:

| Gateway status | Error code           |
| -------------- | -------------------- |
| 401 / 403      | `invalid_credential` |
| 429            | `rate_limited`       |
| 408 / 504      | `timeout`            |
| other 5xx      | `provider_transient` |
| other 4xx      | `provider_permanent` |

Messages are fixed, safe strings. The original error is kept only as `cause` for server logs.

## Capability discovery and versioning

`GET /v1/capabilities` (scope `ai:invoke`) returns each capability's `id`, `version`, `status`
(`ga`/`beta`/`deprecated`), `operation`, `supportsStructuredOutput`, `supportsRedaction` and `description`.

Compatibility policy:

- **API path:** `/v1`. Within v1, changes are **additive only**: new optional fields, new
  capabilities, new error detail fields. Removing or retyping a field means `/v2`.
- **Capabilities:** a breaking change to a capability's input or output ships as a **new
  version** (`text.generate@2`). The old version is marked `deprecated`. It stays callable when
  requested explicitly but is no longer the default, and is removed only after an announced
  sunset.
- **Error codes:** the `ai_*` codes and their HTTP statuses are stable within v1. New codes may be
  added; clients must treat unknown codes by their HTTP status.
- **Model IDs:** `<provider>/<model>`. Gateway-specific identifiers never appear in the contract.

New capabilities (for example `retrieval.query`) are registered with
`CapabilityRegistry.register()` at module start, with an input schema, scope, required model
capability and timeouts.

## Writing a gateway adapter

Implement `GatewayAdapter` in `src/gateway/<name>/`:

1. Resolve with normalized output and usage (`normalizeUsage`), or throw `AiError`. Use
   `aiErrorFromHttpStatus()` for HTTP statuses.
2. Honour the `AbortSignal`: reject promptly once it aborts.
3. Treat `route.credential.gatewayReference` as opaque. Never put secrets, headers or response
   bodies into messages or logs.
4. Forward only `GatewayRequestMetadata` (request/correlation IDs, opaque tenant IDs,
   capability, environment).
5. Run the shared contract suite against it:

   ```ts
   describeGatewayAdapterContract('MyAdapter', () => ({ adapter, route: (scenario) => routeFor(scenario) }));
   ```

   `test/support/gateway-adapter-contract.ts` covers chat, JSON, embeddings, unavailable usage,
   error mapping (no reference leaks) and abort behaviour.

## Wiring status

- `POST /v1/ai/invoke` and `POST /v1/ai/stream` (scope `ai:invoke`, product API keys only) run the
  data plane's engine with the v1 request above. Invoke returns `AIResponse` (HTTP 200) or the
  error envelope; stream returns server-sent events. A client disconnect cancels the gateway
  call. The published contract is `docs/contracts/openapi.json`.
- `POST /v1/playground/invoke` and `POST /v1/playground/stream` (console users only, ADR 0021)
  run the same engine through `AiService`; the stream route sends the same server-sent events
  as `POST /v1/ai/stream`. A product API key gets 403 on both.
- `POST /v1/web/search`, `/fetch` and `/answer` serve products and console users alike
  (`docs/web.md`). They are listed in `GET /v1/capabilities` with an `endpoint` and cannot be run
  through `/v1/ai/invoke`.
- Routing uses the compiled scope snapshot (catalog, model policy and credential binding,
  `docs/model-policy.md`). `GATEWAY_ADAPTER` comes from `GatewayModule`: Portkey or LiteLLM in
  production (`AI_GATEWAY`), the fake elsewhere unless configured (`docs/portkey-adapter.md`,
  `docs/litellm-adapter.md`).
