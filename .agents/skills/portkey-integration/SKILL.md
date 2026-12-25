---
name: portkey-integration
description: Use when writing or reviewing code that talks to Portkey (admin provisioning of BYOK credentials or inference requests) — gives the verified Integrations + Providers API surface and the boundaries the adapter must respect.
---

# Portkey integration

Facts verified 2026-10-23 and re-verified 2026-10-25 against Portkey's docs source, OpenAPI
spec and gateway source. The implementation, its verified API surface and the open questions are
in `docs/portkey-adapter.md`. Decisions are in ADR 0005.

## Boundaries

- All Portkey code lives in `src/gateway/portkey/`. Nothing else imports it. Reuse
  `PortkeyHttp` (timeout, cancellation, size limit), `PortkeyGatewayAdapter` (inference) and
  `PortkeyAdminClient` (Integrations + Providers); do not add an SDK.
- Never call `/virtual-keys`, never send `x-portkey-virtual-key` or
  `virtual_key`. Use Integrations + Providers and `@provider-slug/model`.
- Store only opaque references (integration slug/ID, provider slug/ID,
  workspace ID), status and optional last-four from `masked_key`.
- Slugs/names derive from our opaque credential ID (`cred-<id>`), never from
  tenant names or PII.

## API surface (base `https://api.portkey.ai/v1`, header `x-portkey-api-key`)

| Purpose                  | Call                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Store a provider key     | `POST /integrations` `{name, ai_provider_id, slug?, key?, configurations?, workspace_id?, secret_mappings?}` → `{id, slug}` |
| Rotate key               | `PUT /integrations/{slug}` `{key}`                                                                                          |
| Read (never returns key) | `GET /integrations/{slug}` → includes `masked_key`, `status`, `type`                                                        |
| Remove                   | `DELETE /integrations/{slug}`                                                                                               |
| Enable for workspace     | `PUT /integrations/{slug}/workspaces` `{workspaces:[{id, enabled}], create_default_provider: false}` (default is true!)     |
| Create provider          | `POST /providers` `{name, workspace_id, integration_id, slug?, note?}` → `{id, slug}`                                       |
| Delete provider          | `DELETE /providers/{slug}?workspace_id=` (by slug, not ID)                                                                  |
| Inference                | OpenAI-compatible request with `model: "@{provider_slug}/{model}"`, workspace API key                                       |

Provisioning order: integration → workspace access → provider. Deletion order:
provider → integration. Every step must be idempotent and reconcilable.

## Keys and scopes

- Runtime provisioning: workspace service key with `workspace_integrations.*`
  and `providers.*` scopes only. Inference: a separate workspace service key.
- The organisation Admin API key is not used at runtime.

## Headers and metadata

- Send only `x-portkey-api-key`, `x-portkey-trace-id` (platform request ID) and
  `x-portkey-metadata`. Select the provider with `@provider-slug/model` in the body.
- `x-portkey-metadata`: string values ≤128 chars. Send only platform request/correlation ID,
  opaque tenant IDs, capability, environment and attempt. Never prompts, names, emails or `_user`.

## Errors

- Provider 401/403 (passed through) → `invalid_credential`. Portkey's own 401/403
  (`x-portkey-gateway-exception: true` or `{"status":"failure"}` body) → `unknown`: it is our
  key, never the customer's.
- 412 (budget) and 446 (guardrail) → `policy_denied`. Keep `retry-after-ms`/`Retry-After`.
- Never keep response bodies in errors. Admin 429 retries with bounded backoff.

## Testing

- Unit/contract tests use recorded, scrubbed fixtures and the fake adapter.
- Adapter specs run against `test/support/portkey-stub-server.ts`, including the shared
  `describeGatewayAdapterContract()` suite.
- Live tests live in `src/gateway/portkey/portkey.live-test.ts` (`pnpm test:live`,
  `PORTKEY_LIVE=1`). They must not print keys and must clean up created resources.
