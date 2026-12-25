# 0011 — Native ESM, TypeScript 6.0 and Vitest

- **Status:** Accepted
- **Date:** 2026-10-23
- **Relates to:** ADR 0001 (resolves its open questions)

## Context

Found while scaffolding:

- **NestJS 12 ships as ESM only** (`"type": "module"` in `@nestjs/common`,
  `@nestjs/core`, `@nestjs/testing`, `@nestjs/platform-express`). Jest's
  CommonJS runtime cannot load it (`Must use import to load ES Module`).
- **TypeScript 7.0.2** (the native compiler, npm `latest`) is outside the peer
  ranges of `typescript-eslint` 8.72 (`<6.1.0`) and `ts-jest` 29.4 (`<7`).
  `@nestjs/schematics` 12 requires `>=6.0.0`.
- `nestjs-zod` 5.5 declares peer support only for Nest 10/11.
- Nest's Express adapter converts JSON `SyntaxError`s into
  `BadRequestException(error.message)`. V8 parse messages quote the request
  body (`Unexpected token 's', ..."apiKey": sk-..." is not valid JSON`), so
  submitted secrets could be echoed to clients.

## Decision

1. **The package is native ESM** (`"type": "module"`, `module`/`moduleResolution`
   `nodenext`). Relative imports use explicit `.js` specifiers.
2. **TypeScript is pinned to 6.0.x** (6.0.3), the newest release supported by
   the lint and Nest tooling. Revisit when `typescript-eslint` supports 7.x.
3. **Tests use Vitest** (native ESM) with **`unplugin-swc`**, because SWC emits
   the `emitDecoratorMetadata` output Nest DI needs (Vitest's default esbuild
   transform does not). Two projects: `unit` (`src/**/*.spec.ts`) and `e2e`
   (`test/**/*.e2e-spec.ts`), with v8 coverage.
4. **Validation uses a small in-repo `ZodValidationPipe`** instead of
   `nestjs-zod` until a release supports Nest 12. Errors carry paths and
   messages, never submitted values.
5. **JSON body parsing is owned by the app** (since ADR 0023, in
   `src/common/http/http-exception.filter.ts`): parser errors map to the standard error
   envelope with generic messages (`bad_request`, `payload_too_large`).
6. **Build scripts of dependencies are denied by default** (pnpm policy);
   allow-list entries live in `pnpm-workspace.yaml` with a reason.
7. **Worker entrypoint:** `src/worker.ts` (ADR 0014).
8. **CI** runs `pnpm check` (including the agent-artifact drift check),
   `pnpm audit` and a gitleaks secret scan
   (`.github/workflows/ci.yml`).

## Consequences

- Contributors must write `.js` in relative imports (`tsc` and lint enforce
  resolvability).
- SWC is a native dependency; it ships prebuilt binaries and needs no install
  script.
- `express` is a direct dependency, pinned to the version Nest uses.

## Revisit when

- `typescript-eslint` and the Nest CLI support TypeScript 7 → upgrade.
- `nestjs-zod` (or Nest itself) supports Zod-based DTOs on Nest 12 → consider
  adopting it if it adds value (e.g. OpenAPI generation).
- CI needs more than one job runner or a different provider → update
  the CI workflow.
