# Local end-to-end walkthrough

Run PostgreSQL, the API, a background worker and the web console. The default
fake gateway lets you test inference and document retrieval without a provider
account. The API serves inference itself. No separate data plane is required.

## Prepare a fresh checkout

Install Node.js 24, Docker with Compose v2 and Git. Start Docker. Run the
commands below in Bash. If you already cloned the repository, start at
`corepack enable` in its root. Keep an existing `.env` if you have one.

```bash
git clone https://github.com/Praetor-LLM/praetora.git
cd praetora
corepack enable
pnpm install --frozen-lockfile
test -f .env || cp .env.example .env
chmod a+r docker/postgres/init-roles.sql
pnpm db:up
pnpm build
pnpm db:migrate
```

Compose starts PostgreSQL 16 with pgvector on port 5433. The last command
initializes the database, including the built-in `default` organization.
The schema owner uses `MIGRATION_DATABASE_URL`. The CLI, API and worker use
the restricted `DATABASE_URL`. The example credentials are for local use only.

## Create the first console user

```bash
pnpm admin platform-admin:bootstrap alice --name "Alice Example"
```

Save the temporary password now. It appears once. This command only works
before the first account exists. Use **Users** for additional accounts.
See [organization access](organizations.md) for delegating administration.

## Run the services

Use a separate terminal at the repository root for each command.

| Command                                                     | What to expect                                             |
| ----------------------------------------------------------- | ---------------------------------------------------------- |
| `pnpm start`                                                | API on http://127.0.0.1:3000                               |
| `pnpm start:worker`                                         | Background jobs, including document indexing               |
| `CONSOLE_API_ORIGIN=http://127.0.0.1:3000 pnpm console:dev` | Vite prints the console URL, usually http://localhost:5173 |

For watch mode, use `pnpm start:dev` in the API terminal and wait for the
build to finish before starting the worker. If you set `JOBS_RUN_IN_API=true`
in `.env`, skip the separate worker.

## Verify the installation

From another terminal, check the API directly and through the console proxy.
Use the port Vite printed if it differs. Both requests should report `ok`.

```bash
curl -fsS http://127.0.0.1:3000/health/ready
curl -fsS http://localhost:5173/health/ready
```

Open the console, sign in as `alice`, change the temporary password, scan
the authenticator QR code and store the recovery codes securely.

Continue at [Quickstart step 2](getting-started/quickstart.md#step-2-register-a-product-and-a-customer).
Create `acme-app` and its customer `globex`, issue a scoped key, register a
fake provider key and call the API. The document example verifies the worker.
Wait for `ready` and check that the answer cites `refund-policy`. The fake
gateway produces placeholder text.

## Other local configurations

- [Installation](getting-started/installation.md) covers a standalone PostgreSQL
  instance, LiteLLM with real provider keys and the container stack.
- [Redaction](redaction.md) explains how to start the optional redactor and
  enable it in policy.
- [Console and users](guides/console-and-users.md) covers login and permissions.

## Stop and resume

Press Ctrl+C in each service terminal. Run `docker compose down` to stop
PostgreSQL and keep the data volume. To resume, run `pnpm db:up` and start
the services again. Use the same account and keys.
