# Deployment and operations

How to run Praetor LLM on Render with Render Postgres (ADR 0012), for a small team. Everything
here describes implemented behaviour. Open decisions are marked **Open**.

## Topology

| Component  | Render resource                         | Command                             | Health                                             |
| ---------- | --------------------------------------- | ----------------------------------- | -------------------------------------------------- |
| API        | Web service (Docker, repo `Dockerfile`) | `node dist/main.js` (image default) | `GET /health/live`, `GET /health/ready` (database) |
| Worker     | Background worker (same image)          | `node dist/worker.js`               | Process supervision; queue metrics                 |
| Database   | Render Postgres 16 with `pgvector`      | n/a                                 | Readiness check from the API                       |
| Migrations | API pre-deploy command                  | `node dist/database/migrate.js`     | Fails the deploy on error                          |
| Redactor   | Private service (`docker/redactor`)     | `uvicorn app.main:app` (image)      | `GET /health`; optional, ADR 0029                  |

**Optional data-plane service (ADR 0023).** The API serves `/v1/ai/*` itself. To scale or
deploy the live path separately, run a second web service from the same image with
`node dist/data-plane-main.js` (same `DATABASE_URL`, `AI_GATEWAY`, inference key and base URL
and `DATA_PLANE_*` settings; no admin or provisioning secrets) and route the path prefix
`/v1/ai/` to it at the load balancer or proxy. It holds only the data-plane module, reads policy
snapshots compiled by the API, and writes the usage ledger in batches. The API must keep running:
it compiles the snapshots. **Open:** Render web services have no built-in path routing, so this
needs a proxy in front (or a separate hostname for `/v1/ai/*`).

There is no object storage (ADR 0013), no Redis and no message broker. The Blueprint is
`render.yaml`. **Open:** region and plans. The Blueprint uses placeholders; choose them with
data-residency needs in mind (ADR 0012 open questions).

## First-time setup

1. **Create the Blueprint** from `render.yaml`. Render creates the database, the API and the
   worker, and prompts for every `sync: false` secret.
2. **Database roles** (least privilege, docs/persistence.md). Render's default database user is
   the owner role and is used only for migrations (`MIGRATION_DATABASE_URL`). As that user, run:

   ```sql
   CREATE EXTENSION IF NOT EXISTS vector;            -- pgvector (needed by migration 0008)
   CREATE ROLE praetor_app LOGIN PASSWORD '<generated, stored only in Render>';
   GRANT USAGE ON SCHEMA public TO praetor_app;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO praetor_app;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO praetor_app;
   ```

   Set `DATABASE_URL` for the API and the worker to the `praetor_app` connection string. If
   tables already exist, also run `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA
public TO praetor_app;`.

3. **Gateway:** the blueprint uses the self-hosted LiteLLM proxy (`praetor-litellm`, ADR 0024).
   Create its keys and set `LITELLM_*` (docs/litellm-adapter.md). For Portkey instead, set up the
   workspace and keys (docs/operations/gateway-and-byok.md), set `PORTKEY_*` and
   `AI_GATEWAY=portkey`.
4. **PII redaction** (optional, ADR 0029): the Blueprint creates the private service
   `praetor-redactor` (Standard plan). Generate a token (`openssl rand -base64 32`), set it as
   `REDACTOR_TOKEN` on both `praetor-redactor` and the API, and set the API's `REDACTOR_URL` to the
   service's internal address (`http://<praetor-redactor host>:8080`). Enable it per product with
   the policy's `redaction` field (docs/redaction.md).
5. **Telemetry** (optional, recommended): set `OTEL_EXPORTER_OTLP_ENDPOINT` and
   `OTEL_EXPORTER_OTLP_HEADERS` (docs/observability.md).
6. **Deploy.** The pre-deploy command applies migrations, then the API starts. Check
   `GET /health/ready`.
7. **Create the first platform administrator** from a Render shell on the API service, then sign
   in to the console with the printed one-time password (docs/admin.md):

   ```bash
   node dist/cli/admin.js platform-admin:bootstrap <username> --name "<display name>"
   ```

   `ADMIN_ENCRYPTION_KEY` must be set (Render secret, `openssl rand -base64 32`). Behind Render's
   proxy set `TRUST_PROXY_HOPS` to the number of proxies in front of the service (**open question:**
   confirm the hop count for the chosen Render setup).

8. **Onboard a product** in the console (Platform › Products), or with the operator CLI:

   ```bash
   node dist/cli/admin.js product:create my-product
   node dist/cli/admin.js key:issue my-product --name backend \
     --scopes ai:invoke,credentials:read,credentials:manage,models:read,models:manage,prompts:read,prompts:manage,usage:read,billing:manage,audit:read,documents:read,documents:write,jobs:read,jobs:manage \
     --expires-days 365
   ```

   The plaintext key is printed once. Hand it to the product over a secure channel. Customers
   are created with `customer:create`; grants with `grant:create` (docs/tenancy-and-authorization.md).

Configuration reference: docs/operations/configuration.md.

## Database initialization and service startup

Render builds the image and runs `node dist/database/migrate.js` with the
schema owner connection before serving traffic. If initialization fails, check
the PostgreSQL roles and pgvector extension before retrying. The API and
worker use the runtime role and the same image.

- **Worker:** SIGTERM stops claiming new jobs and waits for running ones. Jobs interrupted by a
  hard kill are reclaimed after their lease (docs/jobs.md).

## Health and readiness

- `/health/live`: the process is up (Docker `HEALTHCHECK` uses it).
- `/health/ready`: the database is reachable within `READINESS_CHECK_TIMEOUT_MS`. Render
  routes traffic only to ready instances.
- Background workers have no HTTP health check on Render. Watch the `jobs.queue.oldest_age`
  metric and worker logs (docs/operations/slos-and-alerts.md).

## Backup and restore

- **Render Postgres backups and PITR** depend on the plan. **Open:** required retention. Restore
  creates a new database from a point in time; switch `DATABASE_URL` and
  `MIGRATION_DATABASE_URL` to it, then redeploy.
- **What the database holds:** tenancy, API key hashes, credential references (no provider
  keys), policies, prompt templates, the usage ledger, audit, jobs, and **retrieval chunk text
  (customer content)**.
- **Deleted customer content in backups:** a deleted document's chunks remain in backups until
  the backup expires. State this retention in customer agreements.
- **Not in the database:** provider keys (in Portkey integrations, or encrypted in
  `praetor-litellm-db` with LiteLLM) and originals (with the products, ADR 0013). A restored
  database refers to gateway resources by `cred-<id>`. Back up `praetor-litellm-db` too and keep
  `LITELLM_SALT_KEY`: without both, customers must re-enter their keys. Run
  `node dist/cli/admin.js credentials:reconcile` after a restore.
- **Test restores** quarterly: restore to a scratch database, point a staging deploy at it, and
  run `GET /health/ready` and a usage summary.

## Tenant offboarding

1. Suspend: `node dist/cli/admin.js product:status <product> suspended` (or `customer:status`).
   Every key stops working immediately.
2. The product deletes its customers' credentials (`DELETE /v1/credentials/{id}`), which removes
   them from the gateway, and its retrieval documents (`DELETE /v1/retrieval/documents/{id}`).
   Without the product's cooperation, an operator does the same with a temporary key issued
   for the product, then revokes it.
3. Run `credentials:reconcile` to clean up any stuck gateway resources.
4. The audit trail and usage ledger are kept for their retention period, then purged by age.
   They contain no content.
5. Hard deletion of tenant rows is blocked by foreign keys while dependent rows exist. Do it only
   with the owner's approval, as a reviewed SQL script, after retention.

## Scaling notes

- **API:** stateless; scale horizontally. Quota counters and concurrency leases live in
  PostgreSQL, so limits hold across instances (request and token limits are slightly soft;
  concurrency limits are exact, docs/resilient-inference.md).
- **Worker:** scale instances or `JOBS_WORKER_CONCURRENCY`. `SKIP LOCKED` lets workers share
  the queue safely.
- **Redactor:** one worker per 2 GB (models take about 1.1 GB; OCR of a scan peaks at about
  1.4 GB). Add instances or raise the plan before raising `WEB_CONCURRENCY`; watch the
  `redaction` stage duration.
- **Database connections:** each process uses up to `DATABASE_POOL_MAX` (default 10).
  Instances × pool size must stay under the plan's connection limit.
