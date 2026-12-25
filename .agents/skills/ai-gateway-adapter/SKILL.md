---
name: ai-gateway-adapter
description: Use when working on AI invocation, AI contracts, capabilities, or a gateway adapter (Portkey, LiteLLM or another) in Praetor LLM — covers provider-neutral contracts, AiError mapping, usage normalization, the GatewayAdapter port and its shared contract tests.
---

# AI contracts and gateway adapters

Guide: `docs/ai-contracts.md`. Decisions: ADR 0004 (provider-neutral contracts), ADR 0005
(Portkey Integrations + Providers), ADR 0024 (self-hosted LiteLLM). For Portkey API details, also
use the `portkey-integration` skill; for LiteLLM, `docs/litellm-adapter.md`.

## When to use

- Changing `src/ai/contracts/`, the data plane (`src/data-plane/`: `InferenceEngine`,
  `CapabilityRegistry`, the `/v1/ai/*` HTTP edge) or `AiService`. The data plane imports only
  its three ports and shared primitives (ADR 0023, lint rule `praetor/data-plane-boundary`).
- Adding a capability (e.g. `retrieval.query`).
- Implementing or changing a `GatewayAdapter` (`src/gateway/<name>/`).

## Steps

1. **Contracts:** import from `src/ai/contracts/index.js` (adapters, capabilities) or
   `src/ai/index.js` (services).
   - Changes within v1 are additive only.
   - Breaking capability changes ship as a new capability version, and the old one is marked
     deprecated.
2. **Requests:** keep `aiRequestSchema` strict. Never add tenant, identity, credential or
   gateway-specific fields; identity comes from `RequestContext`.
3. **Errors:** throw `AiError(code, safeAiMessage(code))`. Map HTTP statuses with
   `aiErrorFromHttpStatus()` and unexpected throws with `toAiError(err, signal)`. At the HTTP
   edge, wrap in `AiHttpException`. Never put provider bodies, headers, keys or prompts in
   messages.
4. **Usage:** build it with `normalizeUsage(raw, source)` and never invent counts. If nothing was
   reported, the usage is `{ source: 'unavailable' }`.
5. **Adapters:**
   - Implement `invoke(invocation, signal)`, honour `signal`, treat `gatewayReference` as opaque,
     and forward only `GatewayRequestMetadata`.
   - Keep vendor code under `src/gateway/<name>/`; Portkey and LiteLLM are lint-isolated
     (`docs/portkey-adapter.md`, `docs/litellm-adapter.md`).
   - Run `describeGatewayAdapterContract()` from `test/support/gateway-adapter-contract.ts`.
6. **Capabilities:** register with `CapabilityRegistry.register()`, giving an input schema,
   `requiredScope`, `requiredModelCapability` and timeouts. Document it in
   `docs/ai-contracts.md`.
7. **Tests:** use `FakeGatewayAdapter` with `fakeRoute()`; the model name selects the behaviour,
   e.g. `fake/error-rate_limited` or `fake/hang`. No real provider calls in default test runs.

## Guardrails

- No Portkey, LiteLLM or provider SDK imports outside `src/gateway/<name>/`.
- Routing (`resolveRoute` over the compiled policy snapshot, `docs/model-policy.md`) must not silently replace a requested
  model the policy forbids; it throws `policy_denied`. Model checks run before credential binding;
  no usable credential is `credential_unavailable`. Model choices for products are policy data,
  never code; the catalog changes only by reviewed pull request.
- Log IDs, codes and durations only. Never log inputs, outputs or credential references.

## Validation

`pnpm check` passes, including the adapter contract suite and the AI e2e tests
(`test/ai.e2e-spec.ts`).
