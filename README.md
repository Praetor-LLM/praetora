<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/logo-dark.svg">
  <img src="docs/assets/brand/logo-light.svg" alt="Praetor LLM" width="520">
</picture>

# Praetor LLM

**One self-hosted API for AI across your products.**

Inference, prompts, retrieval (RAG), bring-your-own-key credentials, model policy, quotas and
usage accounting, behind a provider-neutral API you host yourself.

[![Node.js 24](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![NestJS](https://img.shields.io/badge/NestJS-modular%20monolith-E0234E?logo=nestjs&logoColor=white)](docs/adr/0002-modular-monolith-and-logical-planes.md)
[![PostgreSQL + pgvector](https://img.shields.io/badge/PostgreSQL-16%20%2B%20pgvector-4169E1?logo=postgresql&logoColor=white)](docs/persistence.md)

[Local walkthrough](docs/local-walkthrough.md) · [Documentation](docs/README.md) · [Quickstart](docs/getting-started/quickstart.md) ·
[API reference](docs/reference/api.md) · [Architecture](docs/concepts/architecture.md) ·
[Contributing](CONTRIBUTING.md)

</div>

---

## Why Praetor LLM?

Every product that adds AI ends up rebuilding the same things: storing customers' provider keys
safely, choosing models, retrying failed calls, tracking usage and cost, and keeping one
customer's data away from another's. Praetor LLM does it once, for all your products.

```text
 Your products ──API key──▶ Praetor LLM ──▶ AI gateway (Portkey or LiteLLM) ──▶ OpenAI · Anthropic · Google · Mistral
                             │
                             ├─ tenant isolation    ├─ model policy & fallbacks   ├─ usage ledger & quotas
                             └─ BYOK credentials    └─ prompts & retrieval        └─ audit trail
```

## Features

- 🔐 **Multi-tenant by design.** Products, customers and resource scopes, isolated on every
  query, job and vector. Tenant comes from the credential, never from the request.
- 🔑 **Bring your own key.** Customers connect their own OpenAI, Anthropic, Google or Mistral
  key. It's never stored in the platform database, logged or returned.
- 🧠 **Provider-neutral AI.** Text generation (or streamed as it is generated), schema-validated
  JSON output and embeddings through versioned capabilities, with a published OpenAPI contract.
  No gateway types leak into your code.
- 🧭 **Model policy.** Allow-lists, defaults and fallback models per product and customer,
  changed without a deploy.
- 📝 **Prompt management.** Immutable, versioned prompt templates with typed variables.
- 📚 **Retrieval (RAG).** Ingestion, semantic search on pgvector and answers with citations.
- 🌐 **Web search and pages.** Search with Brave or Tavily, read pages safely, answer with quoted sources.
- 🛟 **Resilience.** Deadlines, bounded retries, policy fallbacks, idempotency and cancellation.
- 📊 **Usage, quotas and billing.** An append-only per-request ledger, daily and monthly quotas,
  concurrency limits shared across instances, and a payer for every request.
- ⚙️ **Background jobs.** A durable, fair, tenant-scoped job queue on PostgreSQL.
- 🖥️ **Web console.** A dark, modern UI for platform administrators and product teams, with
  two-step verification for every user.
- 🧾 **Audit and privacy.** Append-only audit events; prompts, documents, output and secrets are
  never logged.

## Quick start

You need Docker with Compose v2. Nothing is built, and no AI provider account is needed.

```bash
git clone https://github.com/Praetor-LLM/praetora.git && cd praetora
cp .env.example .env                      # local defaults: fake AI gateway
chmod a+r docker/postgres/init-roles.sql  # let the container read the database setup script
docker compose -f docker-compose.yml -f docker-compose.app.yml up -d --wait
docker compose -f docker-compose.yml -f docker-compose.app.yml exec api \
  node dist/cli/admin.js platform-admin:bootstrap alice --name "Alice Example"
```

Open http://localhost:3000 and sign in as `alice` with the password the last command printed. You
then choose a new password and set up an authenticator app. Continue with the
[quickstart](docs/getting-started/quickstart.md#step-2-register-a-product-and-a-customer).

These settings are for your own machine. For production, see [Deployment](docs/guides/deployment.md).

## Develop from source

The [local walkthrough](docs/local-walkthrough.md) covers the API, database, background worker, first
administrator and web console with hot reload. The short version, API only:

Requires Node.js 24, pnpm (via Corepack) and PostgreSQL 16 with pgvector (Docker is easiest).

```bash
git clone https://github.com/Praetor-LLM/praetora.git && cd praetora
corepack enable && pnpm install --frozen-lockfile
cp .env.example .env              # local defaults: fake AI gateway, no provider account needed
chmod a+r docker/postgres/init-roles.sql  # let the container read the local bootstrap script
pnpm db:up                        # PostgreSQL 16 + pgvector in Docker
pnpm build && pnpm db:migrate    # initialize the empty database
pnpm start                        # API on http://127.0.0.1:3000
```

In a second terminal at the repository root, create a product and an API key, connect a (fake) provider key, then make your first AI request:

```bash
pnpm admin product:create my-app
pnpm admin key:issue my-app --name backend --scopes ai:invoke,credentials:manage --expires-days 30
read -rs -p "Paste API key: " PRAETOR_KEY  # Bash, key printed once above
echo

curl -s http://localhost:3000/v1/credentials \
  -H "Authorization: Bearer $PRAETOR_KEY" -H "Content-Type: application/json" \
  -d '{"provider":"openai","apiKey":"sk-test-fake-0000"}'

curl -s http://localhost:3000/v1/ai/invoke \
  -H "Authorization: Bearer $PRAETOR_KEY" -H "Content-Type: application/json" \
  -d '{"capability":"text.generate","input":{"messages":[{"role":"user","content":"Say hello"}]}}'
```

The guide with every step, including the web console, BYOK and retrieval, is the
**[Quickstart](docs/getting-started/quickstart.md)**. To use real providers locally through a
self-hosted LiteLLM proxy, see
[Installation](docs/getting-started/installation.md#run-with-a-local-litellm-proxy-optional).

## Choose your gateway

Praetor LLM reaches AI providers through a gateway. Set `AI_GATEWAY` to one of:

| Value     | Use it when                                                      | You need                                                           |
| --------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| `fake`    | You are developing or evaluating. Answers are canned and offline | Nothing. Refused in production                                     |
| `litellm` | You want to host everything yourself                             | A [LiteLLM](https://github.com/BerriAI/litellm) proxy and database |
| `portkey` | You prefer a managed gateway                                     | A [Portkey](https://portkey.ai) workspace and two service keys     |

Praetor LLM works with LiteLLM and Portkey; it is not affiliated with either. It is tested with
LiteLLM **v1.113.2**; other versions are unsupported. See the
[gateway setup guide](docs/operations/gateway-and-byok.md).

**Optional redactor.** Add the [redactor service](docs/redaction.md) if requests may contain
personal data that the model should not see. It finds names, addresses and text in scans, and needs
about 2 GB of memory. Detection is never complete, so treat it as a second layer. Without the
service, only values with a fixed pattern, such as email addresses, can be redacted.

## Limitations

- The LiteLLM gateway is tested with a real proxy and a stub provider, and Portkey against a stub.
  Neither has automated tests against live providers.
- Daily and monthly quotas can be exceeded slightly by simultaneous requests; concurrency limits are exact.
- Retrieval accepts plain text and Markdown. Send other formats as extracted text.
- The redactor reads English and German only.
- The project makes no compliance certification claims.

The full list is in [Status](docs/status.md).

## Documentation

| Section             | Start here                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Getting started** | [Introduction](docs/getting-started/introduction.md) · [Installation](docs/getting-started/installation.md) · [Quickstart](docs/getting-started/quickstart.md)                                                                                                                                                                                                                                                                    |
| **Concepts**        | [Architecture](docs/concepts/architecture.md) · [Tenancy](docs/concepts/tenancy.md) · [Authentication](docs/concepts/authentication.md)                                                                                                                                                                                                                                                                                           |
| **Guides**          | [Integrate your product](docs/guides/integrate-your-product.md) · [BYOK](docs/guides/byok-credentials.md) · [AI invocation](docs/guides/ai-invocation.md) · [Prompts](docs/guides/prompts.md) · [Retrieval](docs/guides/retrieval.md) · [Model policy](docs/guides/model-policy.md) · [Usage and quotas](docs/guides/usage-quotas-billing.md) · [Console](docs/guides/console-and-users.md) · [Deploy](docs/guides/deployment.md) |
| **Reference**       | [HTTP API](docs/reference/api.md) · [Errors](docs/reference/errors.md) · [Scopes and roles](docs/reference/scopes-and-permissions.md) · [CLI](docs/reference/cli.md) · [Configuration](docs/operations/configuration.md)                                                                                                                                                                                                          |
| **Operations**      | [Deployment](docs/operations/deployment.md) · [Upgrade and back up](docs/operations/upgrading.md) · [Runbooks](docs/runbooks/README.md) · [SLOs and alerts](docs/operations/slos-and-alerts.md) · [Monitoring](docs/operations/monitoring.md) · [Performance](docs/guides/performance.md)                                                                                                                                         |
| **Design**          | [Architecture decision records](docs/adr/README.md) · [Status and limitations](docs/status.md)                                                                                                                                                                                                                                                                                                                                    |

## Architecture at a glance

- **NestJS modular monolith** (native ESM, TypeScript strict) on Node.js 24, running as an API
  and a worker from one image.
- **PostgreSQL 16 + pgvector** for everything durable: no Redis, broker or object storage.
- **An AI gateway** behind a provider-neutral adapter: managed **Portkey** (ADR 0005) or a
  self-hosted **LiteLLM** proxy (ADR 0024), chosen with `AI_GATEWAY`. Only `src/gateway/portkey/`
  and `src/gateway/litellm/` know about them.
- **Web console:** a static React app in `console/`, served on the API's origin.

```text
src/
  platform-auth/  tenancy/       # API keys, tenant context, authorization
  data-plane/                    # /v1/ai/*: snapshot-driven engine, async usage writer (ADR 0023)
  policy-snapshots/              # compiles policy snapshots for the data plane
  ai/  gateway/                  # contracts, AiService, gateway adapters (Portkey, LiteLLM, fake)
  credentials/  model-policy/    # BYOK credentials, catalog and policy routing
  prompts/  usage/  jobs/        # prompt versions, ledger and quotas, durable jobs
  capabilities/retrieval/        # embeddings and tenant-isolated RAG
  capabilities/web/              # web search, page fetching and cited answers
  admin-auth/  admin/            # console users, sessions, 2FA, admin API
  cli/                           # operator CLI
console/                         # web console (React, Vite)
drizzle/                         # reviewed SQL migrations
docs/                            # documentation and ADRs
```

Read more in [Architecture](docs/concepts/architecture.md) and the
[ADRs](docs/adr/README.md).

## Project status

The platform core is implemented and tested: tenancy, inference, prompts, BYOK, model policy,
usage ledger, quotas, durable jobs, retrieval, observability, the admin API and the web console.
The APIs may still change before 1.0. See
[docs/status.md](docs/status.md) for exactly what is implemented and what is not.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the quality gate
(`pnpm check`) and how we work, and [AGENTS.md](AGENTS.md) for the rules that apply to humans and
coding agents alike.

## Security

Please don't report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).

## License

Copyright The Praetor LLM Authors. The code is licensed under the
[Apache License, Version 2.0](LICENSE). The licence covers the code and does not grant rights to use
the Praetor LLM name or logo as a trademark.
See the [release checklist](docs/oss/open-source-checklist.md) and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
