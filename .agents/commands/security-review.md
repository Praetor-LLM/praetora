---
description: Review the current changes for tenant-isolation, secret-handling and provider-neutrality issues.
---

Review the current branch's changes (`git diff` against the base branch) for:

1. **Tenant isolation** — any read/write of tenant-owned data without a trusted
   scope; tenant/customer/resource IDs taken from request bodies, headers or
   job payloads without validation; parent/child access without an explicit
   policy; missing cross-tenant tests.
2. **Secrets** — keys, tokens, auth headers or `.env` values logged, returned,
   persisted, snapshotted or committed; raw provider keys stored in the DB.
3. **Privacy** — prompts, documents, model output or PII in logs, traces,
   errors, metadata sent to the gateway (Portkey, LiteLLM), or audit payloads.
4. **Provider neutrality** — Portkey or LiteLLM types/headers/IDs outside
   `src/gateway/portkey/` or `src/gateway/litellm/`; gateway-specific fields in
   public contracts; any use of the legacy Portkey Virtual Keys API; a
   client-side `api_key`/`api_base` sent to LiteLLM.
5. **Limits** — missing input validation, size limits, timeouts or quotas on new
   endpoints and jobs.

Report findings ranked by severity with file:line, a concrete failure scenario
and a proposed fix. State explicitly if nothing was found.
