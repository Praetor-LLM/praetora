---
description: Tenant isolation, secrets and privacy rules that apply to every change.
alwaysApply: true
---

# Security and tenancy

- Product tenant comes **only** from the authenticated platform credential.
  Customer tenant, resource scope and actor in requests, headers or job
  payloads are claims: validate them against stored relationships and the
  caller's scopes before use.
- Parent/child tenant relationships grant no access without an explicit policy
  (`AccessGrant`). Use `@Ctx()`, `@RequireScopes()` and
  `AuthorizationService.authorizeOrThrow()`; never mark tenant-data routes
  `@Public()`. Follow the `tenant-isolation` skill.
- Every read/write of tenant-owned data (rows, vectors, objects, cache keys,
  jobs, logs, retrieval results, citations) is filtered by a trusted scope.
  Re-check authorization when a job executes and when its result is read.
- Four credential classes never mix: platform API keys (product → Praetor LLM),
  provider BYOK keys (held by the gateway: Portkey or LiteLLM, never in our DB),
  gateway keys (Portkey workspace keys, LiteLLM keys and its master/salt keys:
  platform secrets), and platform administrator sessions (people who run
  the deployment, ADR 0020). Admin routes use `AdminController()` +
  `@RequireAdmin()`; product keys never reach them. Console users reach tenant
  routes only as a product console (ADR 0021: session + `x-praetor-product`, no
  Authorization header, access from `consoles:*` or a product grant, actor
  `user:<username>`); never accept an API key in the console.
- Never log, return, persist, snapshot or commit secrets, auth headers, raw
  provider keys, prompts, documents, model output or PII. Use redaction-aware
  loggers; error messages name the problem, not the value.
- Validate all inputs at trust boundaries with schemas; enforce size limits and
  timeouts.
- Tests for tenant-owned behavior include cross-product, cross-customer and
  cross-resource denial cases.
