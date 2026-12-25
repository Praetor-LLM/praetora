# 0009 — Configuration, secrets handling and deployment model

- **Status:** Accepted (deployment target decided in ADR 0012: Render + GCP)
- **Date:** 2026-10-23

## Context

No deployment environment, cloud account or secrets manager was discoverable
from the repository or provided in the tickets.

## Decision

- **Configuration:** twelve-factor environment variables, validated at startup
  with a Zod schema; the process fails fast with an actionable message that
  names the missing/invalid variable but never prints its value.
  `.env.example` contains placeholders only; `.env*` (except the example) is
  git-ignored.
- **Secrets:** Portkey workspace keys, database credentials and platform
  signing material are injected by the runtime platform's secret manager as
  environment variables (or mounted files). They are never committed, never
  logged and never returned by the API. Provider BYOK keys never touch our
  database (ADR 0005).
- **Packaging:** one OCI container image with two commands (`api`, `worker`),
  non-root user, built in CI.
- **Deployment target:** platform-agnostic container deployment (any managed
  container service with managed PostgreSQL). ADR 0012 describes a
  reference deployment.
- **CI:** GitHub Actions in this repository.
- **Secret scanning and dependency audit:** gitleaks (or GitHub secret
  scanning when enabled) and `pnpm audit` in CI.

## Consequences

- Health (`/health/live`) and readiness (`/health/ready`, checks DB) endpoints
  are required for any orchestrator.

## Revisit when

- An external secrets manager is mandated (e.g. use Portkey secret references
  for platform-managed keys, ADR 0005 §8).
