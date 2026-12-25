# Installation

For a guided first run, follow the [local walkthrough](../local-walkthrough.md).
This page covers the same setup with alternatives for running services in
containers or using a real provider. The default fake gateway needs no provider account.

## Prerequisites

| Requirement | Version           | Notes                                                            |
| ----------- | ----------------- | ---------------------------------------------------------------- |
| Node.js     | 24 (see `.nvmrc`) | `nvm use`, or any version manager                                |
| pnpm        | 12.15.0           | Pinned in `package.json`; `corepack enable` installs it          |
| PostgreSQL  | 16 with pgvector  | Docker is the easiest way; any PostgreSQL 16 with pgvector works |
| Docker      | Compose v2        | Optional, for the database and for building the container image  |

## 1. Clone and install

```bash
git clone https://github.com/Praetor-LLM/praetora.git
cd praetora
corepack enable
pnpm install --frozen-lockfile
```

## 2. Configure

```bash
test -f .env || cp .env.example .env
```

The defaults in `.env.example` match the local database below and select the fake gateway
(`AI_GATEWAY=fake`). Every variable is described in the
[configuration reference](../operations/configuration.md).

> [!TIP]
> To run background jobs (such as document ingestion) without a separate worker process, add
> `JOBS_RUN_IN_API=true` to `.env`.

## 3. Start the database

With Docker:

```bash
chmod a+r docker/postgres/init-roles.sql  # let the container read the local bootstrap script
pnpm db:up
```

This starts PostgreSQL 16 with pgvector and creates two roles: an owner role for migrations and a
least-privilege runtime role for the API and the worker.

<details>
<summary>Without Docker</summary>

Use any PostgreSQL 16 with the pgvector extension installed. As a superuser, create the
`praetor` database and run [`docker/postgres/init-roles.sql`](../../docker/postgres/init-roles.sql)
in it. Then make sure `DATABASE_URL` and `MIGRATION_DATABASE_URL` in `.env` point at it.

</details>

## 4. Build and initialize the database

```bash
pnpm build
pnpm db:migrate
```

The schema includes the built-in [default organization](../organizations.md).
Create the first console account once and save its temporary password.

```bash
pnpm admin platform-admin:bootstrap alice --name "Alice Example"
```

## 5. Run

Start the API, and the worker in a second terminal (skip the worker if you set
`JOBS_RUN_IN_API=true`):

```bash
pnpm start           # API on http://127.0.0.1:3000
pnpm start:worker    # background worker
```

Check that it is healthy:

```bash
curl -s http://localhost:3000/health/ready
```

```json
{ "status": "ok", "checks": { "database": "ok" } }
```

## 6. Start the web console (optional)

```bash
pnpm console:dev     # http://localhost:5173, proxies /v1 and /health to the API
```

Sign in as `alice`, change the password, enroll an authenticator and save your recovery codes. Continue at [Quickstart step 2](quickstart.md#step-2-register-a-product-and-a-customer).

## Run with a local LiteLLM proxy (optional)

To send real requests to providers with your own keys, run the self-hosted
[LiteLLM gateway](../litellm-adapter.md) next to the platform. Docker Compose starts LiteLLM's
official image with the configuration in `docker/litellm/` and its own database,
and creates the two keys the platform uses.

```bash
pnpm local:env       # creates .env if needed and generates the LiteLLM keys in it
pnpm litellm:up      # PostgreSQL, LiteLLM and its database; then creates the platform's keys
```

Then set `AI_GATEWAY=litellm` in `.env` and restart the API and the worker. Customers' provider
keys go in through `POST /v1/credentials` as usual; the proxy itself holds no provider keys.

| Command                  | What it does                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------ |
| `pnpm local:env`         | Fills empty `LITELLM_*` keys in `.env` with random values; never changes other lines |
| `pnpm litellm:up`        | Starts or updates the proxy on `http://localhost:4000`; safe to repeat               |
| `pnpm litellm:reset`     | Deletes the proxy and its database (every stored provider key)                       |
| `pnpm local:env --force` | Replaces the LiteLLM keys; run `pnpm litellm:reset` and `pnpm litellm:up` after it   |

> [!WARNING]
> `pnpm litellm:reset` deletes every provider key stored in the proxy, but the platform's
> database still lists those credentials. Delete and re-create them (`DELETE` then
> `POST /v1/credentials`) afterwards.

Every port is bound to `127.0.0.1` only. The keys live in `.env` (owner-readable only, never
committed) and are never printed. Don't reuse them anywhere else.

## Run everything in containers

The [README quick start](../../README.md#quick-start) runs the published images with the fake gateway,
without Node.js. The console is at http://localhost:3000. `PRAETORA_VERSION` selects another version.

To add LiteLLM, generate its keys in `.env` and set `AI_GATEWAY=litellm` there:

```bash
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD:/repo" -w /repo node:24-bookworm-slim node scripts/local-env.mjs
```

```bash
docker compose -f docker-compose.yml -f docker-compose.litellm.yml -f docker-compose.app.yml -f docker-compose.app.litellm.yml up -d --wait
```

| File                             | Adds                                                                 |
| -------------------------------- | -------------------------------------------------------------------- |
| `docker-compose.yml`             | PostgreSQL                                                           |
| `docker-compose.app.yml`         | Migrations, the API with the console, and the worker                 |
| `docker-compose.litellm.yml`     | The official LiteLLM image and its database                          |
| `docker-compose.app.litellm.yml` | Makes the API and worker wait for LiteLLM; use it with the two above |
| `docker-compose.redactor.yml`    | The redactor                                                         |
| `docker-compose.build.yml`       | Contributors: builds the app from this checkout instead of the image |

Contributors run all of it from source with `pnpm local:env` and `pnpm stack:up`, and stop it with
`pnpm stack:down`, which keeps the data.

## Optional redaction service

The [redactor](../redaction.md) is optional and needs about 2 GB of memory. It masks personal data
before a request reaches the gateway.

- **In containers:** add `-f docker-compose.redactor.yml` to the command above, and set
  `REDACTOR_URL=http://redactor:8080` and `REDACTOR_TOKEN=local-dev-redactor-token` in `.env`.
- **From source:** set `REDACTOR_URL=http://127.0.0.1:8080` and the same token, then run
  `pnpm redactor:up`. The first build downloads language models. Stop it with `pnpm redactor:down`.

Restart the API and worker, then [turn redaction on in the policy](../redaction.md#turning-it-on).

## Troubleshooting

| Symptom                                                   | Fix                                                                                    |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The process exits at startup listing variable names       | A variable in `.env` is missing or invalid. Values are never printed, only names       |
| `pnpm install` fails with an engine error                 | Use Node.js 24                                                                         |
| The worker fails with `ERR_MODULE_NOT_FOUND`              | It started while `start:dev` was rebuilding `dist/`. Start it again                    |
| `/health/ready` returns 503                               | The API cannot reach PostgreSQL. Check `DATABASE_URL` and that the database is running |
| A migration fails on `CREATE EXTENSION vector`            | pgvector is not installed in your PostgreSQL                                           |
| `pnpm litellm:up` says a `LITELLM_*` variable is missing  | Run `pnpm local:env`                                                                   |
| `litellm-bootstrap` fails: a key exists but is not active | Run `pnpm local:env --force`, `pnpm litellm:reset`, then `pnpm litellm:up`             |
| Port 3000, 4000 or 5433 is already in use                 | Stop the other process, or change the left-hand port in the compose file locally       |

## Next steps

- [Quickstart](quickstart.md): create a product and make your first AI request.
