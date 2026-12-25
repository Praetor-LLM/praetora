---
description: Module boundaries, provider neutrality and gateway rules for source code.
globs:
  - src/**
  - test/**
alwaysApply: false
---

# Architecture

- NestJS modular monolith (ADR 0002). Organize by domain module
  (`platform-auth`, `tenancy`, `customers`, `credentials`, `model-policy`, `prompts`, `ai`,
  `gateway`, `usage`, `jobs`, `capabilities/*`, `observability`, `health`).
  Create a module only when an issue needs it.
- Cross-module access goes through a module's exported providers / `index.ts`.
  Never import another module's internals or query its tables directly.
- Control-plane modules own configuration writes; data-plane modules read
  through exported services.
- Provider neutrality (ADR 0004): only `src/gateway/portkey/` may contain
  Portkey types, headers, slugs or HTTP calls, and only `src/gateway/litellm/`
  LiteLLM ones (ADR 0024). Public DTOs and `ai` contracts
  carry no gateway-specific fields. Tests use the fake gateway adapter; see the `ai-gateway-adapter` skill.
- Portkey (ADR 0005): Integrations + Providers, `@provider-slug/model`
  addressing; never the legacy Virtual Keys API or `virtual_key` header.
- LiteLLM (ADR 0024): self-hosted proxy; one named credential plus one wildcard
  model per BYOK credential, `cred-<id>/<model>` addressing; no proxy-side
  retries; never client-side `api_key`/`api_base` in requests.
- Pass the trusted `RequestContext` explicitly into services that touch tenant
  data; do not read tenant identity from ad-hoc request fields.
- Validate config, DTOs, queue payloads and gateway responses with Zod schemas
  (`ZodValidationPipe` for HTTP input).
- Native ESM (ADR 0011): relative imports end in `.js`; import other modules
  only through their `index.js` (exception: `src/ai/contracts/index.js` is the
  public contracts entry for adapters and capabilities). Follow the `nestjs-module` skill.
