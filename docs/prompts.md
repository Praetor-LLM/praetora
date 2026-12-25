# Prompt templates, structured output and request guardrails

Reusable, versioned prompt contracts and fail-closed validation for AI requests.
Code: `src/prompts/`, `src/ai/contracts/structured-output.ts`, `src/data-plane/core/inference-engine.ts`.

## Prompt versions

A prompt is a named series of **immutable versions** stored in PostgreSQL (`prompt_versions`).
A version holds:

- `capability`: the capability it was written for, e.g. `text.generate`;
- `messages`: chat messages with `{{variable}}` placeholders;
- `variables`: declared variables, each with `required` and `maxLength`;
- `outputSchema`: an optional JSON Schema the output must satisfy;
- status metadata: `draft` → `active` → `retired`, timestamps, the creating API key and actor;
- `contentHash`: a SHA-256 over the content, for reproducibility checks.

Content can never change. A database trigger (migration `0004`) rejects any update to name,
version, capability, messages, variables, schema, hash or owner. A change is a new version with
the next number. Several versions can be `active` at once, which allows gradual rollout. Only
`active` versions can be invoked.

Prompts are owned by a product (no customer header) or by one of its customers. At invocation,
the caller's own level is searched first, then the product's shared prompts. Another customer's
prompts are never found.

### API

| Method and path                                                                     | Scope            |
| ----------------------------------------------------------------------------------- | ---------------- |
| `POST /v1/prompts` (creates the next version; `activate: true` to activate at once) | `prompts:manage` |
| `GET /v1/prompts`                                                                   | `prompts:read`   |
| `GET /v1/prompts/{name}/versions`                                                   | `prompts:read`   |
| `GET /v1/prompts/{name}/versions/{version}`                                         | `prompts:read`   |
| `POST /v1/prompts/{name}/versions/{version}/activate`                               | `prompts:manage` |
| `POST /v1/prompts/{name}/versions/{version}/retire`                                 | `prompts:manage` |

Creation is validated: every placeholder must be declared, variable names must be unique, the
template must be at most 100,000 characters, and the output schema must compile (Ajv strict mode,
≤64 KB). Failures return `invalid_prompt` with per-field details. Every change is audited
(`prompt.version_created`, `prompt.version_activated`, `prompt.version_retired`).

## Invoking with a pinned version

```json
POST /v1/ai/invoke
{
  "capability": "text.generate",
  "prompt": { "name": "summarize", "version": 2, "variables": { "text": "…" } },
  "input": { "maxOutputTokens": 300 }
}
```

- `version` is required: requests always pin a version, for reproducibility. The response
  echoes `prompt: {name, version}`.
- The template supplies `input.messages`. `input` may carry only other settings
  (`maxOutputTokens`, `temperature`), so sending `input.messages` with a prompt is rejected.
- **Variables are untrusted data.**
  - They are inserted verbatim in a single pass, so a value containing `{{other}}` is not
    expanded.
  - Unknown, missing required, or oversized variables fail with `ai_validation` before any
    provider call. The error names the variables, never their values.
- Prompt content cannot grant permissions or bypass policy. Scopes, model policy, credential
  binding and quotas apply exactly as for a request without a prompt.
- Prompt templates apply to chat capabilities (`text.generate`).

## Structured output

- A JSON Schema comes from the prompt's `outputSchema` or from the request's
  `responseFormat: {type: "json_schema", name, schema}`. Combining a schema prompt with a request
  `responseFormat` is rejected.
- The selected model must support `structured_output` (docs/model-policy.md); otherwise the
  request fails with `ai_validation` before the provider call. We fail closed rather than
  "best-effort" prompting a model without native support.
- **Server-side validation is always enforced.** Whatever the provider did, the output must be
  JSON that satisfies the schema, or the request fails with **`ai_output_invalid`** (HTTP 502,
  not retryable by default). The output is not returned and not logged.
- Request schemas are compiled (and cached by hash) before invocation. A malformed schema is
  `ai_validation`.

## Guardrails

| Check                                                                                    | Where                   | Failure             |
| ---------------------------------------------------------------------------------------- | ----------------------- | ------------------- |
| HTTP body size (`HTTP_BODY_LIMIT`)                                                       | JSON parser             | 413                 |
| Per-field limits (message ≤200k chars, ≤200 messages, ≤256 texts)                        | request schema          | `ai_validation`     |
| Total input characters after rendering (`text.generate` 400,000; `text.embed` 1,000,000) | inference engine        | `ai_validation`     |
| Prompt variables (declared, required, `maxLength`)                                       | prompt rendering        | `ai_validation`     |
| Output schema                                                                            | after the provider call | `ai_output_invalid` |

## Logging

Prompts, variables, inputs and outputs are **never** logged. Log lines carry IDs, codes and
durations only. Tests capture all log output during prompt and structured-output requests and
assert that neither template text nor variable values appear.
