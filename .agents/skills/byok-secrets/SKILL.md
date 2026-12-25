---
name: byok-secrets
description: Use when handling provider API keys, BYOK credentials, platform secrets or any value that must never be stored, logged or returned in Praetor LLM — covers the Secret wrapper, the credential lifecycle, CredentialProvisioner and secret-safety tests.
---

# BYOK credentials and secrets

Guide: `docs/credentials.md`. Decisions: ADR 0005 (Portkey Integrations + Providers), ADR 0024
(LiteLLM named credentials + wildcard models), ADR 0006 (credential ownership vs payer). Portkey
details: `portkey-integration` skill; LiteLLM details: `docs/litellm-adapter.md`.

## Rules

1. **Wrap at the boundary.** A provider key or platform secret becomes a `Secret`
   (`src/config/secret.ts`) where it enters: the Zod schema (`.transform((v) => new Secret(v))`) or
   config loading. Call `reveal()` only where the value leaves the process (a gateway header or
   body). `Secret` stringifies, serializes and inspects as `[REDACTED]`.
2. **Never store keys.** Provider keys go to the gateway through `CREDENTIAL_PROVISIONER` and are
   dropped. `ai_credentials` holds only the opaque `gateway_reference`, a last-four `key_hint`,
   status and safe metadata. Never add a column, cache entry, job payload or audit field holding
   key material.
3. **Never echo.** Responses, errors, logs, audit metadata and traces carry IDs, kinds and codes
   only. Validation messages describe the rule, not the value. Gateway error bodies are dropped.
4. **Credential classes never mix:** platform API keys (product → Praetor LLM, hashed),
   provider BYOK keys (held by the gateway), gateway keys (Portkey workspace keys, LiteLLM keys; platform config, `Secret`),
   and platform administrator sessions (ADR 0020, never used for tenant routes).
   The inference key is completion-only; provisioning uses its own key (Portkey workspace key,
   or a LiteLLM proxy-admin user's key). LiteLLM's master and salt keys stay on its service.
5. **Lifecycle changes go through `CredentialService`.**
   - Owner = the caller's trusted scope (product or customer, never resource).
   - Transitions are conditional on the current status.
   - The row is written before gateway calls and removed only after gateway cleanup.
   - Every change is audited.
6. **Idempotent gateway steps.** `CredentialProvisioner` operations must succeed when re-run
   after a partial failure. Derive gateway names from the credential ID, never from tenant data.

## Tests

- Cross-tenant: other product, sibling, parent/child customer and product level all get 404 on
  read, rotate, disable, enable and delete, and nothing changes.
- Secret safety: assert the submitted key is absent from responses, `dumpAllRows()`, audit
  events, captured logs and `inspect()`/`JSON.stringify()` of errors. Use obviously fake keys
  (`sk-test-fake-…`).
- Failure paths with `FakeCredentialProvisioner.failNext(op, kind, { partial })`: retry after a
  partial provisioning, interrupted deletion, rotation failure, reconciliation.
