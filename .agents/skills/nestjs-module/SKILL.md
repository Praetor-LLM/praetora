---
name: nestjs-module
description: Use when adding or changing a NestJS module, controller, provider, DTO or HTTP endpoint in Praetor LLM — covers layout, ESM imports, config injection, validation, error envelope, health checks and tests.
---

# NestJS module conventions

## When to use

Creating a domain module (`platform-auth`, `tenancy`, `credentials`, ...),
adding an endpoint, or adding a provider that other modules consume.

## Layout

```text
src/<module>/
  <module>.module.ts      # @Module; exports only what other modules may use
  <module>.controller.ts  # thin: validate input, call service, return DTO
  <module>.service.ts     # business logic; takes RequestContext explicitly
  <module>.schemas.ts     # Zod schemas for request/response DTOs
  index.ts                # public surface; other modules import only this
  *.spec.ts               # unit tests next to the code
test/<module>.e2e-spec.ts # e2e via test/support/create-test-app.ts
```

## Steps

1. Create the module only if the issue needs it (ADR 0002). Register it in
   `AppModule.forRoot` imports.
2. **ESM:** relative imports end in `.js` (`'./thing.service.js'`,
   `'../config/index.js'`). Import other modules only via their `index.js`.
3. **Config:** inject with `@Inject(APP_CONFIG) config: AppConfig`. Add new
   variables to `src/config/config.schema.ts`, `.env.example` and the README
   table. Secrets are never logged or given defaults.
4. **Validation:** define a Zod schema and use
   `@Body(new ZodValidationPipe(schema))` (same for `@Query`/`@Param`). Use
   `z.strictObject` for request bodies.
5. **Errors:** throw Nest `HttpException`s. For a specific code, throw with a
   payload `{ code, message, details? }` (`ApiErrorPayload`). The global filter
   renders the envelope. Never put secrets or submitted values in messages.
6. **Routes:** controllers are under `/v1` automatically. Admin/control-plane
   routes go under `v1/admin/...`.
7. **Readiness:** if the module depends on external infrastructure, register a
   `ReadinessCheck` with `ReadinessRegistry` in `onModuleInit` (honour the
   `AbortSignal`).
8. **Logging:** `new Logger(Class.name)`; log IDs and outcomes, never payloads.
9. **Tests:** unit-test services and pure functions; e2e-test endpoints with
   `createTestApp({ extra })`, including validation failures and, for tenant
   data, cross-tenant denial.

## Guardrails

- No Portkey or LiteLLM imports outside `src/gateway/portkey/` and `src/gateway/litellm/`
  (lint-enforced).
- No product-specific names in modules, DTOs or routes.
- Do not add a dependency for something a few lines of code cover.

## Validation

`pnpm check` passes (lint, format, typecheck, unit + e2e tests, build,
agent-artifact drift).
