# AGENTS.md — Praetor LLM

Shared instructions for all coding agents (Cursor, Claude Code, others) and
human contributors. Tool-specific rules, skills and commands are generated from
`.agents/` — see `docs/agent-artifacts.md`.

## What this repository is

A standalone, product-agnostic, multi-tenant AI Platform-as-a-Service
(NestJS + TypeScript modular monolith). Consuming products call this API; they
never call the AI gateway (Portkey or LiteLLM) or AI providers directly. Keep product-specific logic, data and secrets outside this repository.

Architecture decisions live in `docs/adr/` and are binding. The
module map is `docs/concepts/architecture.md`. The request or GitHub issue is the source of scope.

## Before you change anything

1. Read the request or GitHub issue in full, including acceptance criteria and blockers.
2. Read the relevant ADRs and existing code/conventions in the area you touch.
3. Read the relevant rules/skills (`.claude/` or `.cursor/`, generated from `.agents/`).
4. If something is unverified (an external API, a version, a limit), verify it
   or record it as an open question. Do not invent behavior.

## Non-negotiable rules

- **Tenancy:** resolve the product tenant only from the authenticated platform
  credential. Caller-supplied tenant/customer/resource IDs are claims to
  validate, never proof. Hierarchy grants nothing without an explicit policy.
  Every query on tenant-owned data takes a trusted scope.
- **Secrets:** never log, return, persist or commit provider keys, gateway keys
  (Portkey, LiteLLM), platform API key secrets, auth headers or `.env` values. No raw provider keys
  in the application database — only opaque references and safe metadata.
- **Privacy:** do not log prompts, documents, model output or PII by default.
- **Provider neutrality:** gateway/provider types, headers and IDs stay inside
  their adapter folder (`src/gateway/portkey/`, `src/gateway/litellm/`). Public
  contracts carry no gateway-specific fields.
- **Portkey:** use Integrations + Providers (`@provider-slug/model`). Never use
  the legacy Virtual Keys API or `virtual_key` header (ADR 0005).
- **LiteLLM:** self-hosted proxy; one named credential plus one wildcard model
  per BYOK credential (`cred-<id>/<model>`), no proxy-side retries, never a
  client-side `api_key`/`api_base` (ADR 0024).
- **Scope discipline:** implement what the issue asks. No speculative
  abstractions, no new infrastructure (Redis, Kafka, Temporal,
  LangChain/LangGraph, vector DBs, microservices) without an ADR.
- **Tests accompany behavior changes**, including negative/cross-tenant cases.
- **Migrations are additive and reviewed**; never edit an applied migration.
- **Architecture changes require an ADR** (new or superseding).

## Commands

Node 24 and pnpm (via `corepack enable`). See README for setup.

```bash
pnpm install --frozen-lockfile
pnpm start:dev       # run the API locally (watch mode)
pnpm check           # agents:check, lint, format:check, typecheck, unit + e2e tests, build
pnpm agents:sync     # regenerate .cursor/ and .claude/ from .agents/
```

CI (`.github/workflows/ci.yml`) runs quality checks, dependency and secret scans,
a PostgreSQL rehearsal and sidecar tests. Run `pnpm check` before pushing.

## Git and reporting

- Use small, focused commits and reference the relevant issue when available.
- Never force-push shared branches, rewrite others' history or change git remotes.
- Report changed files, checks and unmet acceptance criteria in the pull request.

## Editing agent artifacts

Edit `.agents/**` (canonical), then run
`node scripts/sync-agent-artifacts.mjs`. Never edit generated files in
`.cursor/` or `.claude/` directly; CI fails on drift.
