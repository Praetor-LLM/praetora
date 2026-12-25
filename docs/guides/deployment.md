# Deploy to production

Praetor LLM runs as two processes from one container image, plus PostgreSQL 16 with pgvector. This
guide is the production checklist. The full procedure, including Render, is in
[Deployment and operations](../operations/deployment.md).

## Topology

| Component               | Runs                                                     | Health                                  |
| ----------------------- | -------------------------------------------------------- | --------------------------------------- |
| API                     | `node dist/main.js` (image default)                      | `GET /health/live`, `GET /health/ready` |
| Worker                  | `node dist/worker.js` (same image)                       | Process supervision, queue metrics      |
| Data plane              | Optional: `node dist/data-plane-main.js` (same image)    | `GET /health/live`, `GET /health/ready` |
| Database initialization | `node dist/database/migrate.js`, before starting the API | Fails the release on error              |
| Database                | PostgreSQL 16 with the `vector` extension                |                                         |
| Console                 | Included in the image and served by the API at `/`       |                                         |

The API serves `/v1/ai/*` itself. To scale the AI routes on their own, run the optional data-plane
process and route the `/v1/ai/` path prefix to it; the API must keep running, because it compiles
the policy the data plane reads. See
[Deployment and operations](../operations/deployment.md#topology).

The repository's [`render.yaml`](../../render.yaml) Blueprint describes this topology on Render.
Any platform that runs containers and PostgreSQL works.

## Checklist

### Database

- [ ] PostgreSQL 16 with `CREATE EXTENSION vector`.
- [ ] Two roles: the **owner** for migrations (`MIGRATION_DATABASE_URL`) and a **runtime** role
      with data access only (`DATABASE_URL`). See
      [first-time setup](../operations/deployment.md#first-time-setup).
- [ ] Backups and a tested restore.

### Configuration

- [ ] `PLATFORM_ENVIRONMENT` set, such as `prod`. API keys embed it.
- [ ] `AI_GATEWAY=litellm` with `LITELLM_BASE_URL`, `LITELLM_INFERENCE_API_KEY` and
      `LITELLM_PROVISIONING_API_KEY` (see [LiteLLM adapter](../litellm-adapter.md)), or
      `AI_GATEWAY=portkey` with `PORTKEY_INFERENCE_API_KEY`, `PORTKEY_PROVISIONING_API_KEY` and
      `PORTKEY_WORKSPACE_ID` (see [Gateway and BYOK](../operations/gateway-and-byok.md)).
- [ ] `ADMIN_ENCRYPTION_KEY` set from `openssl rand -base64 32`, and backed up. Losing it means
      every user re-enrolls their authenticator.
- [ ] `TRUST_PROXY_HOPS` set to the number of proxies in front of the API, so sign-in limits use
      the real client IP.
- [ ] Secrets come from your platform's secret store, never from committed files.
- [ ] [Connect optional monitoring](../operations/monitoring.md) for traces and metrics if needed.

All variables: [configuration reference](../operations/configuration.md). The process refuses to
start with invalid configuration and names the variables (never the values).

### Release

1. Pull the image for your version, `ghcr.io/praetor-llm/praetora:<version>`, or build it from the
   repository's `Dockerfile`. The release notes list the digest to pin.
2. Initialize the schema with the database role configured in `MIGRATION_DATABASE_URL`.
3. Start (or roll) the API, then the worker.
4. Check `GET /health/ready`.

### First run

```bash
node dist/cli/admin.js platform-admin:bootstrap <username> --name "<display name>"
```

Sign in to the console with the printed one-time password, then onboard products from
**Products**.

## Production behaviour

With `NODE_ENV=production` the platform:

- refuses the fake AI gateway;
- requires `ADMIN_ENCRYPTION_KEY` and refuses the development key;
- uses `Secure`, `__Host-` session cookies;
- sends security headers on every response (`nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`) and `no-store` on admin responses.

## Operate it

- [SLOs and alerts](../operations/slos-and-alerts.md)
- [Secrets rotation](../operations/secrets-rotation.md)
- [Scaling and extension points](../operations/architecture-and-extension.md)
- [Runbooks](../runbooks/README.md)
