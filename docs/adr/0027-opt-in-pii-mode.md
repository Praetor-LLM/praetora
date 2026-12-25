# 0027 — Opt-in PII mode for requests containing personal data

- **Status:** Accepted (implemented; see Implementation notes)
- **Date:** 2026-12-16
- **Relates to:** ADR 0026 (document input); refines the privacy rules in AGENTS.md

## Context

The platform does not log prompts, documents or model output by default, and
holds no provider keys. It has no documented policy for requests that
deliberately contain personal data. Products that forbid sending PII without
such a policy cannot use document analysis (for example, identity documents). Retention and training terms are decided by
each provider, not by this platform, and must not be assumed.

## Decision

1. **Per-tenant opt-in.** A product tenant (and optionally a customer tenant)
   enables "PII mode" through the control plane, off by default. The setting is
   part of the policy snapshot. A request is treated as a PII request only if the
   caller marks it (`dataClass: 'personal'`) **and** the tenant scope has PII mode
   enabled; a marked request without the opt-in is refused (`policy_denied`).
2. **Model eligibility.** The catalog records, per model/provider, a verified and
   dated data-handling attribute (`zeroRetention`: yes/no/unknown, source link,
   date). PII requests route only to models verified as zero-retention for the
   credential in use; BYOK customers are told this depends on their own provider
   agreement. `unknown` is treated as not eligible. Fallbacks follow the same rule.
3. **Platform behaviour for PII requests.** Request and response bodies are never
   logged or persisted (already the default; asserted by tests for this path).
   Idempotency/result caching of bodies is disabled for these requests. Usage
   records keep token counts and a `personalData: true` flag only.
4. **Audit trail.** Each PII request writes an audit event: tenant scope, actor,
   capability, model, request ID, timestamp. No content.
5. **Optional redaction** is not part of this decision; it can be added later as
   its own capability.
6. **Documentation.** `docs/` states exactly what the platform guarantees and
   what it cannot (provider-side retention).

## Alternatives considered

- **No platform change; products self-police:** leaves every product unable to
  analyse documents.
- **Always-on redaction:** unreliable for scans and images; false assurance.
- **Platform-wide zero-retention claim:** not verifiable for BYOK providers.

## Consequences

- New policy field, catalog data-handling attribute, audit event type, tests for
  cross-tenant denial and for no body logging on this path.
- Provider data-handling facts need verification from primary sources before any
  model is marked eligible.

## Open questions

- Which provider terms/endpoints give zero retention for each catalog model (to verify).
- Whether customers may opt in independently of their product, or only the product.

## Revisit when

- A provider changes retention terms, or a consumer needs regional data residency.

## Implementation notes (2026-12-17)

- **Opt-in is product-level only.** `PUT /v1/model-policy` on the product accepts `personalDataMode` (default `false`, so an omitted field turns it off). A customer policy cannot enable it (`invalid_model_policy`); customers inherit the product setting. This resolves the open question conservatively.
- **Request marker:** `dataClass: 'personal'` on the AI request. Without product opt-in it fails `ai_policy_denied`.
- **Eligibility:** the catalog `dataHandling` attribute (`zeroRetention: 'verified' | 'no'`, `source`, `verifiedOn`). **No model has it set**, because no provider retention terms have been verified from a primary source. Until a maintainer records one in a reviewed catalog change, every personal-data request fails with `ai_policy_denied` ("not verified for requests containing personal data"). Default-routed fallbacks without it are skipped; requested models are never swapped.
- **No body logging or caching:** unchanged and asserted; idempotency stores only a request hash, never bodies. The ledger records `personal_data` (migration 0017) on each request next to tenant, actor, capability, model, request ID and timestamp: that row is the audit trail. It carries no content and is readable through `GET /v1/usage/requests/:id` as `personalData`.
- **BYOK:** eligibility reflects the platform's verified facts about a provider and model; a customer's own provider agreement is theirs to confirm.
- Optional redaction is still out of scope.

## Provider data handling, and the attestation that follows from it (2026-12-19)

Read from the providers' own documentation:

- **OpenAI** ([Data controls](https://developers.openai.com/api/docs/guides/your-data)): abuse-monitoring logs, which can contain prompts and responses, are kept up to 30 days by default. Zero Data Retention or Modified Abuse Monitoring needs prior OpenAI approval, is set per organization and project, and some endpoints are not eligible even then. See that page for the endpoint list.
- **Anthropic** ([API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)): standard API retention is 30 days. Zero data retention is enabled per organization by the account team and does not extend to other organizations. Only the Fable and Mythos 5.x models are named as not available under legacy zero retention. Inline PDFs on the Messages API are eligible; the Files API, batch processing and code execution are not.

Consequence: zero retention is a property of the provider account behind a credential, not of a model. The decision is therefore:

1. **Per-credential attestation.** The credential's owner confirms (`POST /v1/credentials/:id/zero-retention-attestation` with `{ "confirm": true }`) that zero data retention is enabled on the provider account behind that key. The platform cannot verify this; it records who attested and when, and writes an audit event. `DELETE` on the same path revokes it. Rotating the key clears it, because the new key may belong to another provider organization. Only an active credential can be attested.
2. **Catalog exclusion, not eligibility.** A model carries `zeroRetentionExcluded` (source and date) only when the provider documents it as unavailable under zero retention even on an approved account. No catalog model has it today.
3. **Rule.** A personal-data request is served only when the product enabled personal data mode, the credential in use is attested, and the model is not excluded. Otherwise `ai_policy_denied`. Default-routed fallbacks apply the same rule; a requested model is never swapped.
4. **What the platform does not guarantee:** that the attestation is true, or anything about endpoints this platform does not use. Attesting without an arrangement with the provider is the credential owner's responsibility.
