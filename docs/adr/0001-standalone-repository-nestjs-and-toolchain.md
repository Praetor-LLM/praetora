# 0001 — Standalone repository, NestJS and toolchain

- **Status:** Accepted
- **Date:** 2026-10-23

## Context

The platform serves multiple products, so it must not live in
or depend on a consuming product's repository. It starts greenfield: no existing
framework, package manager, CI or conventions to inherit.

The planned design needs modules by domain, dependency injection (to swap
gateway/vector/storage adapters and inject fakes in tests), request guards for
authentication/authorization, validation pipes, and a separately runnable
worker that reuses the same modules.

## Decision

- **Repository:** the platform has its own repository. No code,
  configuration or secrets of a consuming product are copied in.
- **Framework:** NestJS (current stable major at scaffold time; 12.x on
  2026-10-23). Its modules, DI, guards, pipes, interceptors and
  `@nestjs/testing` map directly onto the planned boundaries. The worker is a
  second entrypoint using `NestFactory.createApplicationContext` over the same
  modules (no HTTP server).
- _Updated by ADR 0023 (2026-12-10): the HTTP adapter is now Fastify, adopted for the
  latency-sensitive live path._
- **HTTP adapter:** Express (Nest default). Fastify is not adopted until a
  measured throughput need exists.
- **Runtime:** Node.js **24 LTS** ("Krypton", Active LTS). Pinned via
  `.nvmrc`/`.node-version` and `engines`. Node 26 is not LTS yet; Node 20 is
  end-of-life.
- **Language:** TypeScript with `strict: true` plus
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and
  `noImplicitOverride`.
- **Package manager:** pnpm, pinned through the `packageManager` field in
  `package.json`; the lockfile is committed and CI installs with
  `--frozen-lockfile`.
- **Quality tooling:** ESLint (flat config, `typescript-eslint`), Prettier,
  `tsc --noEmit` typecheck, unit + integration tests, build, dependency audit
  and secret scanning in CI.
- **Validation:** runtime schemas with Zod at trust boundaries (config, HTTP
  DTOs, queue payloads, gateway responses). Using one schema library for
  config, DTOs and AI structured-output validation avoids a second validation
  stack (`class-validator`). ADR 0011 records the Nest integration.

## Alternatives considered

- Fastify/Express without a framework — less ceremony, but we would rebuild
  DI, module boundaries and guard conventions by hand.
- Hono / tRPC — strong for edge/thin APIs, weaker fit for a DI-heavy modular
  monolith with a worker.
- Separate repositories per capability — premature; see ADR 0002.

## Consequences

- Contributors need NestJS familiarity; agent skills document the module
  conventions.
- The TypeScript version, module system, test runner and validation
  integration are recorded in ADR 0011 (native ESM,
  TypeScript 6.0, Vitest + SWC, in-repo Zod pipe).
- Exact versions of every dependency are pinned by the lockfile, not by ADRs.

## Revisit when

- A deployment target imposes a runtime constraint (e.g. edge runtime without
  Node APIs).
- Profiling shows the HTTP adapter is a bottleneck.
- Node 26 becomes Active LTS (upgrade, not a redesign).
