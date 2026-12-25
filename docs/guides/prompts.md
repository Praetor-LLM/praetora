# Prompt management

Keep prompts out of your code. Store them as **versioned templates** on the platform, review and
activate new versions without a deploy, and invoke an exact version so results are reproducible.

**Scopes:** `prompts:read` to list and view, `prompts:manage` to create, activate and retire.

## Concepts

- A **prompt** is a name, such as `summarize`, with a series of **versions** (1, 2, 3, …).
- A **version** is immutable. It holds the capability it was written for, chat messages with
  `{{variable}}` placeholders, declared variables, an optional output schema, and a content hash.
- A version's status moves from `draft` to `active` to `retired`. Only `active` versions can be
  invoked, and several can be active at once, which allows gradual rollouts.
- Prompts belong to the product (shared with all customers) or to one customer. A customer finds
  its own prompts first, then the product's.

## Create a version

```bash
curl -s -X POST https://praetor.example.com/v1/prompts \
  -H "Authorization: Bearer $PRAETOR_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "summarize",
    "capability": "text.generate",
    "description": "Short summary of a document",
    "messages": [
      { "role": "system", "content": "You are concise." },
      { "role": "user", "content": "Summarize: {{text}}" }
    ],
    "variables": [{ "name": "text", "required": true, "maxLength": 20000 }],
    "activate": true
  }'
```

```json
{
  "name": "summarize",
  "version": 1,
  "capability": "text.generate",
  "status": "active",
  "variables": [{ "name": "text", "required": true, "maxLength": 20000 }],
  "outputSchema": null,
  "contentHash": "90d439f06cff5f761d4f8bb53c76b4e82c3bf3511cfe5c88243c1f1688ec54f9",
  "customerTenantId": null,
  "activatedAt": "2026-12-10T16:22:38.712Z"
}
```

Posting the same name again creates the next version. Omit `activate` to create a `draft`.

The platform validates every version: each placeholder must be declared, variable names must be
unique, the template is at most 100,000 characters, and an output schema must be a valid JSON
Schema (at most 64 KB). Problems return `400 invalid_prompt` with per-field details.

## Invoke a pinned version

```json
POST /v1/ai/invoke
{
  "capability": "text.generate",
  "prompt": { "name": "summarize", "version": 1, "variables": { "text": "…" } },
  "input": { "maxOutputTokens": 300 }
}
```

- `version` is required, so every request is reproducible. The response echoes
  `"prompt": {"name": "summarize", "version": 1}`.
- The template supplies the messages. `input` carries only settings such as `maxOutputTokens`
  and `temperature`.
- A missing, unknown or oversized variable fails with `ai_validation` before any provider call.
  The error names the variable, never its value:

```json
{ "error": { "code": "ai_validation", "message": "Missing prompt variables: text", "retryable": false } }
```

> [!NOTE]
> Variables are treated as data. They're inserted in a single pass, so a value that contains
> `{{other}}` is not expanded, and a prompt can never grant permissions or bypass policy.

## Structured output from a prompt

Add an `outputSchema` to a version and every invocation of it must return JSON that matches the
schema, or it fails with `ai_output_invalid`. See
[AI invocation › Structured output](ai-invocation.md#structured-output).

## Roll out a new version

1. Create version 2 without `activate`.
2. Test it by invoking `version: 2` from a staging path.
3. Activate it: `POST /v1/prompts/summarize/versions/2/activate`.
4. Switch your code to `version: 2`. Both versions work during the switch.
5. Retire version 1: `POST /v1/prompts/summarize/versions/1/retire`.

## API

| Method and path                                       | Scope            |
| ----------------------------------------------------- | ---------------- |
| `POST /v1/prompts`                                    | `prompts:manage` |
| `GET /v1/prompts`                                     | `prompts:read`   |
| `GET /v1/prompts/{name}/versions`                     | `prompts:read`   |
| `GET /v1/prompts/{name}/versions/{version}`           | `prompts:read`   |
| `POST /v1/prompts/{name}/versions/{version}/activate` | `prompts:manage` |
| `POST /v1/prompts/{name}/versions/{version}/retire`   | `prompts:manage` |

Every change is written to the audit log (`prompt.version_created`, `prompt.version_activated`,
`prompt.version_retired`).

## From the web console

The product console's **Prompts** page lists versions, checks placeholders as you write, and lets
you activate and retire versions. The **AI Playground** runs any active version with your own
variables.

## Learn more

- [Prompts internals](../prompts.md): immutability, guardrails and logging
