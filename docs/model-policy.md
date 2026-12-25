# Model catalog, model policies and routing

How the platform decides which model and which credential serve a request (ADR 0002,
ADR 0006). Code: `src/model-policy/`. Products never name gateway-specific models or providers:
they ask for a capability and, optionally, a platform model ID.

## Layers

| Layer                  | Where                                 | Changed by                                                             |
| ---------------------- | ------------------------------------- | ---------------------------------------------------------------------- |
| **Platform catalog**   | `src/model-policy/model-catalog.ts`   | Pull request (reviewed); bumps `CATALOG_VERSION`                       |
| **Platform defaults**  | `PLATFORM_DEFAULTS` in the same file  | Pull request                                                           |
| **Organization limit** | `organizations.allowed_models`        | Installation operator through the organization API                     |
| **Product policy**     | `model_policies` row (customer NULL)  | `PUT /v1/model-policy` with `models:manage`, no customer header        |
| **Customer policy**    | `model_policies` row for the customer | `PUT /v1/model-policy` with `models:manage` and `x-customer-tenant-id` |

Product-specific model choices are data (policies), never code. The catalog lists only facts we
rely on: model ID (`<provider>/<model>`), provider, capabilities (`chat`, `embeddings`,
`structured_output`), status and limits we have verified (currently embedding dimensions only).

### Catalog `2026-12-17.1`

| Model                           | Capabilities                                         | Notes                             |
| ------------------------------- | ---------------------------------------------------- | --------------------------------- |
| `openai/gpt-4o-mini`            | chat, structured_output, image_input                 | platform default for `chat`       |
| `openai/gpt-4o`                 | chat, structured_output, image_input                 |                                   |
| `openai/text-embedding-3-small` | embeddings (1536)                                    | platform default for `embeddings` |
| `openai/text-embedding-3-large` | embeddings (3072)                                    |                                   |
| `anthropic/claude-sonnet-5-5`   | chat, structured_output, image_input, document_input |                                   |
| `anthropic/claude-haiku-5-5`    | chat, structured_output                              |                                   |

`GET /v1/models` returns each model's `capabilities`, `limits`, `unsupportedParameters` and `reasoningEfforts`
(both always arrays) and `zeroRetentionExcluded` (null unless the provider documents the model as unavailable under
zero data retention), so a client can shape its request to the model the tenant uses instead of learning by 400s.

A model may also list `unsupportedParameters` (today only `temperature`, set on the Claude 5.x models, which
reject a custom value). A request that sets such a parameter is refused with `ai_validation` naming the
parameter, before the provider is called; default-routed fallbacks that reject it are skipped.

`structured_output` is listed only where the provider accepts the OpenAI-style `json_schema`
response format. Google and Mistral credentials can be stored but have no catalog
models yet; add them by pull request when needed. A `deprecated` model stays selectable; a
`disabled` one is rejected with `validation`.

## Effective policy

For a request from product P (and optionally customer C):

- **Allowed models** = catalog (not disabled) ∩ organization allowlist (if set) ∩ P's `allowedModels` (if set) ∩ C's `allowedModels`
  (if set). An empty organization list blocks all models, including defaults and fallbacks. A customer policy can only **narrow** the product's: saving a customer allowlist with
  a model the product does not allow is rejected.
- **Default per model capability** = C's default, else P's, else the platform default.
- **Credential fallback** is narrow-only: `product` only if P sets `product` **and** C has not set
  `none`; otherwise `none`. A customer may opt out of the product credential but can never opt in
  when P has not enabled it; saving such a customer policy is rejected (400
  `invalid_model_policy`, path `credentialFallback`).
- **Fallback providers** (`fallbackProviders`) limit which product credentials the fallback covers.
  `null` or omitted means every provider. The effective list is P's ∩ C's, and is empty when the
  fallback is `none`; a customer list with a provider P does not share is rejected.

Resource-scoped callers use their customer's (or product's) policy; resources have no policy.

**PII redaction** (`redaction`, ADR 0029) is set on the **product** policy only; customers inherit
it. Saving a non-default `redaction` on a customer policy is rejected (`invalid_model_policy`, path
`redaction`). Fields and behaviour: docs/redaction.md. Changes are audited with `redaction_mode`.

## Routing rules (`resolveRoute`)

The control plane compiles these inputs into each scope's policy snapshot (ADR 0023,
`docs/contracts/policy-snapshots.md`). The data plane applies them in `resolveRoute`
(`src/data-plane/core/inference-engine.ts`).

Static and explainable; no autonomous routing until measured requirements justify one.

1. **Requested model:**
   - not in the catalog, or disabled → `ai_validation` (400);
   - lacks the capability's model capability (e.g. an embedding model for `text.generate`) → `ai_validation`;
   - lacks `structured_output` when the request asks for `json_schema` → `ai_validation`;
   - not in the effective allowlist → `ai_policy_denied` (403).

   A requested model is **never** silently replaced.

2. **No requested model:** the effective default for the capability. If policy no longer allows
   it → `ai_policy_denied`, which tells the product to fix its policy.
3. **Credential** (decided separately from the model choice and from who pays, ADR 0006):
   - the caller's own active credential for the model's provider (customer credential for a
     customer caller, product credential for a product-level caller);
   - otherwise, for a customer caller, the product's credential **only if** the effective
     `credentialFallback` is `product` and `fallbackProviders` includes the provider;
   - otherwise `ai_credential_unavailable` (422). This includes none configured, disabled,
     invalid, or still provisioning.

   A sibling, parent or child customer's credential is never used.

Every check above runs **before** any provider call.

## API

| Method and path        | Scope           | Result                                                                      |
| ---------------------- | --------------- | --------------------------------------------------------------------------- |
| `GET /v1/models`       | `models:read`   | Models the caller may use, with `defaultFor`, and `catalogVersion`          |
| `GET /v1/model-policy` | `models:read`   | The policy at the caller's level, the effective policy and `catalogVersion` |
| `PUT /v1/model-policy` | `models:manage` | Replaces the policy at the caller's level; validated; audited               |
| `POST /v1/ai/invoke`   | `ai:invoke`     | Runs a capability (docs/ai-contracts.md)                                    |

```json
PUT /v1/model-policy
{
  "allowedModels": ["openai/gpt-4o-mini", "openai/text-embedding-3-small"],
  "defaultModels": { "chat": "openai/gpt-4o-mini" },
  "fallbackModels": { "chat": ["anthropic/claude-haiku-5-5"] },
  "credentialFallback": "product",
  "fallbackProviders": ["brave"]
}
```

- Omitted or `null` fields inherit: no allowlist restriction, defaults from the parent level,
  fallback from the parent level.
- `defaultModels` keys are model capabilities (`chat`, `embeddings`). Each default must exist,
  support its capability and be in the effective allowlist.
- Invalid policies return `invalid_model_policy` with per-field `details`.
- Every change is audited as `model_policy.updated`, recording the catalog version.

## Not in this ticket

- Retries, fallbacks, quotas and idempotency are covered in docs/resilient-inference.md.
  `fallbackModels` (up to 5 per capability, validated like defaults) is used only for
  default-routed requests.
- Payer/billing resolution and usage records: docs/usage-ledger.md.
