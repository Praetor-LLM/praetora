---
description: Implement a new gateway adapter behind the provider-neutral GatewayAdapter port.
argument-hint: adapter name and gateway
---

Implement the gateway adapter described in the argument (Claude Code: `$ARGUMENTS`; Cursor: the
text typed after the command).

1. Follow the `ai-gateway-adapter` skill and read `docs/ai-contracts.md`. For Portkey, also follow
   `portkey-integration` and ADR 0005; for LiteLLM, ADR 0024 and `docs/litellm-adapter.md`.
2. Create `src/gateway/<name>/` with the adapter class implementing `GatewayAdapter`:
   - normalized output and usage;
   - `AiError` mapping via `aiErrorFromHttpStatus()` / `toAiError()`;
   - abort handling;
   - no secrets or vendor bodies in errors or logs.
3. Add a spec that runs `describeGatewayAdapterContract()` against recorded, scrubbed fixtures
   or a local stub server. No live calls by default; a live test must be opt-in via an env flag
   and secret-safe.
4. Keep vendor types inside the adapter directory. Add an ESLint import boundary for it if it is
   a new vendor.
5. Bind it under `GATEWAY_ADAPTER` only through configuration, and update
   `docs/ai-contracts.md` (wiring status).
6. Run `/run-quality-checks` and `/security-review`, then report the real results.
