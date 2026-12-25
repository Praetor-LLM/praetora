# 0004 — Provider-neutral AI contracts behind gateway adapters

- **Status:** Accepted
- **Date:** 2026-10-23

## Context

Products must call the platform, never Portkey or a provider SDK. Portkey must be
replaceable, and tests must run without network calls or spend.

## Decision

- The `ai` module defines internal contracts: `AIRequest`, `AIResponse`,
  `AIUsage`, `ProviderAttempt`, `AIModel` (+ capabilities), `AICredentialRef`,
  `CapabilityDefinition`, and a typed error taxonomy: `validation`,
  `policy_denied`, `invalid_credential`, `rate_limited`, `timeout`,
  `provider_transient`, `provider_permanent`, `cancelled`, `unknown`.
- The `gateway` module defines a `GatewayAdapter` port (invoke chat/completion,
  embeddings; provision/rotate/delete credential resources; normalize usage
  and errors). Implementations: `PortkeyGatewayAdapter` and a deterministic
  `FakeGatewayAdapter` for tests.
- Portkey types, headers, slugs, IDs, error codes and response shapes live
  only inside `gateway/portkey/`. A lint boundary rule forbids importing it
  elsewhere.
- The public HTTP API exposes no gateway-specific fields. Gateway resource IDs
  are stored as opaque `GatewayResourceMapping` references.
- Contracts are versioned (`v1` path prefix); additive changes only within a
  major version.

## Alternatives considered

- Call Portkey's OpenAI-compatible API directly from services — fastest, but
  couples every caller to Portkey semantics and blocks replacement.
- Adopt LangChain/LangGraph as the abstraction — heavy, opinionated, and not
  needed for inference + RAG; may be revisited for agent workflows.

## Consequences

- A small amount of mapping code per adapter.
- Contract tests run against the fake adapter and against recorded Portkey
  fixtures; a single opt-in live test validates Portkey.

## Revisit when

- A second gateway/provider path is needed (validates the port design).
- Agent/tool-execution requirements exceed what the contracts express.
