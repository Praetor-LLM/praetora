# 0012 — Render as a reference deployment; GCP for optional cloud services

- **Status:** Accepted. Object storage deferred by ADR 0013 (the Render decisions stand).
- **Date:** 2026-10-24
- **Relates to:** ADR 0009 (gives its open deployment target a reference), ADR 0008 (amends the
  object-storage row)

## Context

ADR 0009 keeps the platform deployable on any container service with managed PostgreSQL, but
leaves operators without a worked example. One documented, version-controlled deployment makes the
requirements concrete: health checks, migrations, roles, secrets and private networking.

Facts checked 2026-10-24 (re-verify when implementing):

- Render Postgres supports the `pgvector` extension on PostgreSQL 13+
  (`CREATE EXTENSION vector;`). Run
  `SELECT * FROM pg_available_extensions WHERE name = 'vector'` to confirm the
  shipped pgvector version.
- Render runs Docker-based web services and background workers. HTTP health
  checks (`healthCheckPath`) exist **only for web services**. Background
  workers are not health-checked and cannot receive private-network traffic.
  Services must bind `0.0.0.0` (our default `HOST`).
- Blueprints (`render.yaml`) describe services, databases and env vars as code.
- **Unverified:** whether Render offers OIDC/workload identity tokens that GCP Workload Identity
  Federation could trust.
- **Verified 2026-10-23 (Portkey Terraform provider source):** Portkey secret
  references support `aws_sm`, `azure_kv` and `hashicorp_vault` only. **GCP
  Secret Manager is not supported.**

## Decision

**Render is one deployment option, not a requirement.** The repository ships a generic Blueprint for
it. Nothing in the application depends on Render; any host that runs containers and PostgreSQL 16+
with pgvector works.

| Concern                | Choice in the Render example                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API                    | Render **web service** from the repo `Dockerfile`; `healthCheckPath: /health/ready`; `PLATFORM_ENVIRONMENT` per environment                                                                     |
| Worker                 | Render **background worker** from the same image with the worker command. Liveness relies on process supervision plus job heartbeats in PostgreSQL                                              |
| Database               | **Render Postgres** (PostgreSQL 16+), with `pgvector` enabled by migration. The app connects with least-privilege credentials, migrations with a separate role                                  |
| Queue                  | Tenant-scoped jobs table in PostgreSQL (ADR 0014). No Redis/Render Key Value                                                                                                                    |
| Object storage         | _Deferred by ADR 0013._ If it returns: Google Cloud Storage behind the `BlobStore` port, one private bucket per environment, uniform bucket-level access, tenant/resource-scoped object keys    |
| GCP authentication     | _Deferred by ADR 0013._ If needed: a service account per environment limited to its bucket, with the key in a secret file and rotated, or Workload Identity Federation where the host allows it |
| Platform secrets       | Environment variables / secret files (gateway keys, DB URLs). An external secret manager is the upgrade path if centralized rotation or audit is required (new ADR)                             |
| Telemetry              | OpenTelemetry via OTLP (ADR 0008) to any compatible backend                                                                                                                                     |
| Infrastructure as code | `render.yaml` Blueprint in the repository root                                                                                                                                                  |
| Local development      | Docker Compose PostgreSQL + pgvector. No object-storage emulator needed (ADR 0013)                                                                                                              |

## Alternatives considered

- **Document only generic containers:** portable, but every operator has to work out migrations,
  roles and private networking alone.
- **GCP-native hosting (Cloud Run + Cloud SQL):** a valid deployment, with more setup than a
  reference example needs.

## Consequences

- Operators on other hosts map the same components: API, worker, migration step, PostgreSQL, and
  optionally LiteLLM and the redactor on a private network.
- **Portkey secret references cannot point at GCP Secret Manager.**
  Platform-managed provider keys (ADR 0005 §8) are therefore stored directly
  on the Portkey integration (write-only, never returned), or in one of the managers Portkey
  supports.
- Regions, plans, connection limits and backup retention are the operator's choice.

## Open questions

1. Does Render issue OIDC tokens usable for GCP Workload Identity Federation? This matters only if
   ADR 0013 is revisited.

## Revisit when

- Render cannot meet a scaling, networking or compliance need of a reference deployment → document
  another host in a new ADR.
- Centralized secret rotation/audit is required → choose a secret manager.
