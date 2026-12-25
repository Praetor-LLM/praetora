# Model policy

Decide which models each product and customer may use, which model is the default, and what to
fall back to when a provider has trouble. Policies are data, so you change them without a
deploy.

**Scopes:** `models:read` to view, `models:manage` to change.

## Three layers

```mermaid
flowchart LR
    PC["Platform catalog<br/>and defaults"] --> PP["Product policy"] --> CP["Customer policy"]
```

| Layer            | Who sets it                                                 | Can                                         |
| ---------------- | ----------------------------------------------------------- | ------------------------------------------- |
| Platform catalog | The platform team, by pull request                          | List the models the platform supports       |
| Product policy   | The product (`PUT /v1/model-policy`, no customer header)    | Restrict models, set defaults and fallbacks |
| Customer policy  | The product, for one customer (with `x-customer-tenant-id`) | Narrow the product's policy further         |

A customer policy can only **narrow** the product's: it can't allow a model the product doesn't.

## The catalog

`GET /v1/models` returns the models the caller may use:

```json
{
  "models": [
    {
      "id": "openai/gpt-4o-mini",
      "provider": "openai",
      "capabilities": ["chat", "structured_output"],
      "status": "active",
      "defaultFor": ["chat"]
    }
  ],
  "catalogVersion": "2026-10-25.1"
}
```

| Model                           | Capabilities            | Platform default for |
| ------------------------------- | ----------------------- | -------------------- |
| `openai/gpt-4o-mini`            | chat, structured output | chat                 |
| `openai/gpt-4o`                 | chat, structured output |                      |
| `openai/text-embedding-3-small` | embeddings (1536)       | embeddings           |
| `openai/text-embedding-3-large` | embeddings (3072)       |                      |
| `anthropic/claude-sonnet-5-5`   | chat, structured output |                      |
| `anthropic/claude-haiku-5-5`    | chat, structured output |                      |

Model IDs are always `<provider>/<model>`; gateway-specific names are rejected.

## Set a policy

```bash
curl -s -X PUT https://praetor.example.com/v1/model-policy \
  -H "Authorization: Bearer $PRAETOR_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "allowedModels": ["openai/gpt-4o-mini", "anthropic/claude-haiku-5-5", "openai/text-embedding-3-small"],
    "defaultModels": { "chat": "openai/gpt-4o-mini" },
    "fallbackModels": { "chat": ["anthropic/claude-haiku-5-5"] },
    "credentialFallback": "product"
  }'
```

| Field                | Meaning                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `allowedModels`      | Allow-list. `null` means no extra restriction at this level                                 |
| `defaultModels`      | Default per model capability (`chat`, `embeddings`) when a request names no model           |
| `fallbackModels`     | Up to 5 per capability, tried in order when the default fails with a temporary error        |
| `credentialFallback` | `product` lets customers use the product's provider key when they have none; `none` doesn't |
| `fallbackProviders`  | Providers whose product key is shared, such as `["brave"]`; `null` shares every provider    |

`PUT` replaces the whole policy at the caller's level. Omitted or `null` fields inherit from the
level above. The response shows both your policy and the **effective** policy after
inheritance. `GET /v1/model-policy` returns the same.

Invalid policies (an unknown model, a default that isn't allowed, a customer widening the
product's list) return `400 invalid_model_policy` with per-field details. Every change is audited
as `model_policy.updated`.

## How a request is routed

1. **A model is named:** it must exist, support the capability (and structured output if asked),
   and be allowed. Otherwise the request fails; it is never replaced.
2. **No model is named:** the effective default is used, and on temporary failures the
   `fallbackModels` are tried in order.
3. **A credential is chosen** for the model's provider: the caller's own key, else the product's
   key if `credentialFallback` is `product`, else `422 ai_credential_unavailable`.

All of this happens before any provider call.

## Common recipes

**Lock a customer to one cheap model**

```json
PUT /v1/model-policy   (x-customer-tenant-id: globex)
{ "allowedModels": ["openai/gpt-4o-mini"] }
```

**Sponsor customers who haven't connected a key** — connect a product-level credential (no
customer header) and set `"credentialFallback": "product"` on the product policy. A customer can
opt out with `"credentialFallback": "none"` on its own policy.

To share only some keys, list them:

```json
{ "credentialFallback": "product", "fallbackProviders": ["brave"] }
```

Customers then use your Brave key for [web search](web.md) but still need their own model key, even if
you add a product-level model key later. `PUT /v1/model-policy` replaces the whole policy, so send
`fallbackProviders` every time: leaving it out shares every provider again.

**Survive an OpenAI outage** — allow a second provider, add it to `fallbackModels`, and make sure
the customer (or the product, with fallback) has a key for it.

## Learn more

- [Model policy internals](../model-policy.md) and [Resilient inference](../resilient-inference.md)
