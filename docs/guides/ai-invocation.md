# AI invocation

`POST /v1/ai/invoke` runs an AI **capability**: a provider-neutral operation with a versioned
input and output contract. You don't name a gateway or provider; you name a capability and,
optionally, a platform model ID. `POST /v1/ai/stream` runs the same request and streams the text
as it is generated.

**Scope:** `ai:invoke`. These routes accept product API keys only; console users run requests in
the console's AI Playground.

The machine-readable contract for `/v1/ai/*` (request and response schemas, stream events, error
codes, headers and the API key format) is the OpenAPI document
[`docs/contracts/openapi.json`](../contracts/openapi.json).

## Capabilities

| Capability      | Operation | Input                           | Output           | Structured output |
| --------------- | --------- | ------------------------------- | ---------------- | ----------------- |
| `text.generate` | chat      | `messages`, generation settings | `text` or `json` | Yes               |
| `text.embed`    | embedding | `texts` (1–256)                 | `embeddings`     | No                |

List them at runtime with `GET /v1/capabilities`. The list also has `web.search`, `web.fetch` and
`web.answer`, which have their own endpoints (given in `endpoint`): see
[Web search and pages](web.md).

## Generate text

```bash
curl -s -X POST https://praetor.example.com/v1/ai/invoke \
  -H "Authorization: Bearer $PRAETOR_API_KEY" -H "x-customer-tenant-id: globex" \
  -H "Content-Type: application/json" \
  -d '{
    "capability": "text.generate",
    "input": {
      "messages": [
        { "role": "system", "content": "You are concise." },
        { "role": "user", "content": "Summarize: …" }
      ],
      "maxOutputTokens": 300,
      "temperature": 0.2
    },
    "idempotencyKey": "summary-42",
    "metadata": { "feature": "summaries" }
  }'
```

```json
{
  "requestId": "1c857e33-d790-4148-8604-f07a13c7b2f3",
  "correlationId": "4a4bd4e9-6800-4bba-b9e2-ad9124494b0c",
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
      "usage": { "source": "provider_reported", "inputTokens": 120, "outputTokens": 48, "totalTokens": 168 }
    }
  ]
}
```

## Request fields

| Field               | Required | Description                                                                                  |
| ------------------- | -------- | -------------------------------------------------------------------------------------------- |
| `capability`        | Yes      | `text.generate` or `text.embed`                                                              |
| `capabilityVersion` | No       | Defaults to the newest non-deprecated version                                                |
| `model`             | No       | A platform model ID such as `openai/gpt-4o`. Omit it to use the policy's default             |
| `input`             | Yes*     | Validated by the capability. *With `prompt`, it carries only settings like `maxOutputTokens` |
| `prompt`            | No       | `{name, version, variables}` to run a stored prompt version ([Prompts](prompts.md))          |
| `responseFormat`    | No       | `{"type":"text"}` or `{"type":"json_schema","name":…,"schema":{…}}`                          |
| `timeoutMs`         | No       | 1,000–300,000 ms, capped by the capability's maximum. Covers all retries                     |
| `idempotencyKey`    | No       | Prevents the same logical request from running twice                                         |
| `metadata`          | No       | Up to 16 labels for your own reporting. Never sent to the gateway                            |

> [!NOTE]
> The request is a strict object: unknown fields are rejected with `ai_validation`. In
> particular, you can't pass tenant IDs, scopes or credential IDs in the body; those come only
> from your key and headers.

## Choose a model

- **Omit `model`** (recommended): the platform uses the default from the customer's policy, then
  the product's, then the platform's. If the call fails with a temporary error, configured
  fallback models are tried in order.
- **Set `model`**: the platform uses exactly that model or fails. A requested model is never
  swapped silently; if policy doesn't allow it you get `403 ai_policy_denied`.

`GET /v1/models` lists the models the caller may use. See [Model policy](model-policy.md).

## Structured output

Ask for JSON that matches a schema. The platform validates the output on the server, whatever the
provider did:

```json
{
  "capability": "text.generate",
  "model": "openai/gpt-4o-mini",
  "input": { "messages": [{ "role": "user", "content": "Classify this ticket: …" }] },
  "responseFormat": {
    "type": "json_schema",
    "name": "ticket_label",
    "schema": {
      "type": "object",
      "properties": { "label": { "type": "string", "enum": ["billing", "bug", "other"] } },
      "required": ["label"]
    }
  }
}
```

- Success returns `"output": { "type": "json", "value": { "label": "billing" } }`.
- Output that isn't valid JSON for the schema fails with `502 ai_output_invalid`. It's never
  returned half-valid.
- The model must support structured output (`structured_output` in `GET /v1/models`), or the
  request fails with `ai_validation` before any provider call.

## Stream text

`POST /v1/ai/stream` takes the same body as `/v1/ai/invoke` for `text.generate` and returns
[server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
(`Content-Type: text/event-stream`):

```bash
curl -N -X POST https://praetor.example.com/v1/ai/stream \
  -H "Authorization: Bearer $PRAETOR_API_KEY" -H "x-customer-tenant-id: globex" \
  -H "Content-Type: application/json" \
  -d '{"capability":"text.generate","input":{"messages":[{"role":"user","content":"Write a haiku"}]}}'
```

```text
event: start
data: {"v":1,"requestId":"1c857e33-…","correlationId":"4a4bd4e9-…","capability":{"id":"text.generate","version":1},"model":{"id":"openai/gpt-4o-mini","provider":"openai"}}

event: delta
data: {"text":"Morning "}

event: delta
data: {"text":"light on the lake"}

event: done
data: {"usage":{"source":"provider_reported","inputTokens":12,"outputTokens":17,"totalTokens":29},"attempts":[…]}
```

- Events arrive in this order: one `start`, any number of `delta`, then one `done` or `error`.
- Problems found before the stream starts (validation, policy, quota, credentials, or every
  attempt failing) are ordinary JSON error responses with their HTTP status, not a stream.
- Retries and fallbacks happen only before the first `delta`. A failure after it ends the stream
  with an `error` event that carries the same fields as the error envelope:
  `data: {"error":{"code":"ai_provider_transient","message":"…","retryable":true,"correlationId":"…"}}`.
  The text already received is incomplete; retry the whole request if you need it.
- Streaming supports chat capabilities only, without `responseFormat` or a prompt that defines an
  output schema (`ai_validation`).
- Closing the connection cancels the provider call and records the request as `ai_cancelled`.
- Text is sent as it arrives from the provider, without buffering. If a proxy sits in front of
  the platform, make sure it doesn't buffer `text/event-stream` responses.

## Embeddings

```json
{ "capability": "text.embed", "input": { "texts": ["first passage", "second passage"] } }
```

```json
{
  "model": { "id": "openai/text-embedding-3-small", "provider": "openai" },
  "output": { "type": "embeddings", "dimensions": 1536, "vectors": [[-0.029002, 0.039769, "…"], ["…"]] },
  "usage": { "source": "provider_reported", "inputTokens": 7, "totalTokens": 7 }
}
```

For search over your documents, use [Retrieval](retrieval.md) instead: it stores and isolates the
vectors for you.

## Limits

| Limit                                    | Value                                     |
| ---------------------------------------- | ----------------------------------------- |
| HTTP body                                | `HTTP_BODY_LIMIT` (1 MB by default) → 413 |
| Messages per request                     | 200                                       |
| Characters per message                   | 200,000                                   |
| Total input characters (`text.generate`) | 400,000                                   |
| Total input characters (`text.embed`)    | 1,000,000                                 |
| Timeout, `text.generate`                 | 60 s default, 300 s maximum               |
| Timeout, `text.embed`                    | 30 s default, 120 s maximum               |

Platform quotas (requests, tokens and requests running at once) also apply; see
[Usage, quotas and billing](usage-quotas-billing.md).

## Response headers

| Header          | Meaning                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------- |
| `x-request-id`  | The correlation ID: yours if you sent one, otherwise generated. Quote it when reporting a problem   |
| `Server-Timing` | Platform time per stage (`auth`, `snapshot`, `quota`, `gateway`, `backoff`, `usage`) and `overhead` |
| `Retry-After`   | On retryable errors that carry `retryAfterMs`, in seconds                                           |

`overhead` is the time the platform added around the provider: total time minus waiting for the
provider and retry backoff.

## Reliability built in

Before answering, the platform:

1. retries temporary failures (rate limits, timeouts, provider errors) with jittered backoff,
   within your deadline;
2. falls back to the policy's `fallbackModels` for default-routed requests;
3. records the request and every attempt in the usage ledger. Usage appears in reports within
   about a fifth of a second of the request finishing.

The `attempts` array in the response shows exactly what happened. Tune the behaviour with the
`AI_*` settings in the [configuration reference](../operations/configuration.md).

## Versioning

The API is versioned in the path (`/v1`). Within v1, changes are additive only. A breaking change
to a capability ships as a new capability version (`text.generate@2`); the old version stays
callable when requested explicitly until an announced sunset.

## Learn more

- [OpenAPI contract for `/v1/ai/*`](../contracts/openapi.json)
- [AI contracts](../ai-contracts.md) and [Resilient inference](../resilient-inference.md)
- [Error reference](../reference/errors.md)
