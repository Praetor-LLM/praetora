# Contributing

Thanks for helping improve Praetor LLM. Read the [code of conduct](CODE_OF_CONDUCT.md)
and [project conventions](AGENTS.md). Use GitHub issues for public bug reports and proposals.
Unless you explicitly state otherwise, contributions are submitted under the
[Apache License, Version 2.0](LICENSE) as described in section 5.

## Setup

```bash
corepack enable                 # Node 24 (.nvmrc), pnpm 12 via packageManager
pnpm install --frozen-lockfile
pnpm check                      # agent artifacts, lint, format, typecheck, unit + e2e tests, build
```

Tests need no services: PostgreSQL runs in process (PGlite with pgvector) and the AI gateway is
a deterministic fake. To run the app locally, see
[Installation](docs/getting-started/installation.md).

## Quality checks

```bash
pnpm check          # everything below, in order
pnpm agents:check   # agent artifacts in sync + sync script tests
pnpm lint           # ESLint (type-aware) incl. the gateway import boundaries
pnpm format:check   # Prettier
pnpm typecheck      # tsc --noEmit
pnpm test           # unit tests (Vitest)
pnpm test:e2e       # e2e tests booting the app
pnpm test:live      # opt-in live Portkey tests (PORTKEY_LIVE=1; see docs/portkey-adapter.md)
pnpm build          # compile to dist/
pnpm db:generate    # generate a SQL migration from *.schema.ts changes (review it!)
pnpm audit          # production dependency audit (needs registry access)
```

## Documentation

User-facing docs live in `docs/getting-started/`, `docs/concepts/`, `docs/guides/` and
`docs/reference/`, indexed by [docs/README.md](docs/README.md). Module internals stay in the
top-level `docs/*.md` files, and decisions in `docs/adr/`. When you change behaviour, update the
guide and the reference in the same change, and run examples against a local instance rather
than writing them from memory.

## How we work

- **Start from the issue.** Implement what it asks; list other findings as follow-ups.
- **ADRs are binding** (`docs/adr/`). An architectural change needs a new or superseding ADR in
  the same change.
- **Tenancy:**
  - every tenant-owned query takes a trusted `TenantScope`;
  - routes declare `@RequireScopes()`;
  - add cross-tenant tests for every new path (docs/security-test-matrix.md,
    `.claude/skills/testing-security`).
- **Secrets and privacy:** never log, return, persist or commit keys, auth headers, prompts,
  documents, outputs or PII. Use obviously fake values in tests (`sk-test-fake-…`).
- **Provider neutrality:** gateway code stays in its adapter folder (`src/gateway/portkey/`,
  `src/gateway/litellm/`; lint-enforced).
- **Migrations:** generate with `pnpm db:generate`, review the SQL, keep them additive, and never
  edit an applied migration.
- **Dependencies:** pin exact versions, add one only with a need stated in an issue, then run
  `pnpm licenses:notices`.
- **Agent artifacts:** edit `.agents/**`, then run `pnpm agents:sync`. Never edit `.claude/` or
  `.cursor/` directly.
- **Commits:** small, descriptive and linked to the relevant issue when available. Never force-push shared branches.

## Pull requests

CI runs the same `pnpm check`, the dependency audit and a secret scan
(`.github/workflows/ci.yml`). Describe what changed, how it was tested, and any follow-ups.

## Reporting security issues

Please don't open public issues for vulnerabilities. See [`SECURITY.md`](SECURITY.md).
