# Praetor LLM documentation

Welcome to the Praetor LLM documentation. Praetor LLM is a self-hosted, multi-tenant platform that gives
your products one API for AI: inference, prompts, retrieval (RAG), bring-your-own-key provider
credentials, model policy, quotas and usage accounting.

Start with the [local walkthrough](local-walkthrough.md) to run PostgreSQL, the API,
a worker and the web console. The fake gateway runs without provider credentials.

## Getting started

| Page                                            | What you'll learn                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| [Local walkthrough](local-walkthrough.md)       | Start all local services and verify them with a request                   |
| [Introduction](getting-started/introduction.md) | What the platform does, who uses it, and the main building blocks         |
| [Installation](getting-started/installation.md) | Run the API, the worker, the database and the web console on your machine |
| [Quickstart](getting-started/quickstart.md)     | Create a product, issue an API key and make your first AI request         |

## Concepts

| Page                                         | What you'll learn                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| [Architecture](concepts/architecture.md)     | Components, the request lifecycle and where your data lives              |
| [Organization access](organizations.md)      | Understand the default organization, delegated administration and policy |
| [Tenancy](concepts/tenancy.md)               | Products, customers, resource scopes, and how isolation is enforced      |
| [Authentication](concepts/authentication.md) | API keys, console users, provider keys and gateway keys, kept apart      |

## Guides

| Guide                                                       | Use it to                                                             |
| ----------------------------------------------------------- | --------------------------------------------------------------------- |
| [Integrate your product](guides/integrate-your-product.md)  | Call the API from your backend: headers, errors, retries, idempotency |
| [Bring your own key (BYOK)](guides/byok-credentials.md)     | Let customers connect their own model or web search provider key      |
| [AI invocation](guides/ai-invocation.md)                    | Generate text, structured JSON and embeddings                         |
| [Prompt management](guides/prompts.md)                      | Store versioned prompt templates and invoke a pinned version          |
| [Retrieval (RAG)](guides/retrieval.md)                      | Index documents, search them and answer questions with citations      |
| [Web search and pages](guides/web.md)                       | Search the web, read pages safely and answer with quoted sources      |
| [Background jobs](guides/background-jobs.md)                | Track and cancel long-running work such as document ingestion         |
| [Model policy](guides/model-policy.md)                      | Choose which models each product and customer may use, with fallbacks |
| [Usage, quotas and billing](guides/usage-quotas-billing.md) | Report usage, set limits, decide who pays, and read the audit trail   |
| [Web console and users](guides/console-and-users.md)        | Run the platform from the browser: users, roles and product consoles  |
| [Deploy to production](guides/deployment.md)                | Production checklist and the Render deployment                        |
| [Performance and load tests](guides/performance.md)         | Measured latency and capacity limits                                  |

## Reference

| Reference                                                            | Contents                                                   |
| -------------------------------------------------------------------- | ---------------------------------------------------------- |
| [HTTP API](reference/api.md)                                         | Every endpoint, header and scope                           |
| [Errors](reference/errors.md)                                        | The error envelope and every error code                    |
| [Scopes, permissions and roles](reference/scopes-and-permissions.md) | API key scopes, console permissions and built-in roles     |
| [Operator CLI](reference/cli.md)                                     | `admin` commands for bootstrap, tenants, keys and recovery |
| [Configuration](operations/configuration.md)                         | Every environment variable                                 |

## Operations

- [Optional monitoring](operations/monitoring.md) for metrics, logs and traces.
- [Deployment and operations](operations/README.md): topology, releases, backups, SLOs, secrets
  rotation and scaling.
- [Runbooks](runbooks/README.md): what to do during an incident.

## Design and internals

These documents explain how each module works inside. Read them when you change the platform
itself.

| Document                                                  | Topic                                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Architecture decision records](adr/README.md)            | Every binding architectural decision and its rationale                             |
| [AI contracts](ai-contracts.md)                           | Capability contracts, the gateway adapter port, compatibility                      |
| [Tenancy and authorization](tenancy-and-authorization.md) | Authorization rules, access grants and job context                                 |
| [Credentials](credentials.md)                             | BYOK credential lifecycle, states and reconciliation                               |
| [Model policy](model-policy.md)                           | Catalog, policy layers and routing rules                                           |
| [Prompts](prompts.md)                                     | Prompt versions, structured output and guardrails                                  |
| [Resilient inference](resilient-inference.md)             | Deadlines, retries, fallbacks, quotas and idempotency                              |
| [Usage ledger](usage-ledger.md)                           | Ledger schema, payer attribution and audit                                         |
| [Policy snapshot contract](contracts/policy-snapshots.md) | The versioned policy format the AI data plane applies                              |
| [Usage ledger contract](contracts/usage-ledger.md)        | The versioned, append-only usage record and concurrency leases                     |
| [Jobs](jobs.md)                                           | The durable job table and the worker                                               |
| [Retrieval](retrieval.md)                                 | Storage, isolation and search performance                                          |
| [Web capabilities](web.md)                                | Safe page fetching, search credentials, answers and metering                       |
| [Persistence](persistence.md)                             | Database roles, tenant-owned tables and migrations                                 |
| [Portkey adapter](portkey-adapter.md)                     | How the gateway adapter talks to Portkey                                           |
| [LiteLLM adapter](litellm-adapter.md)                     | How the gateway adapter talks to a self-hosted LiteLLM proxy, and how to set it up |
| [Observability](observability.md)                         | Logs, traces, metrics and redaction                                                |
| [Administration](admin.md)                                | Administrator accounts, sessions and the admin API                                 |
| [Web console](console.md)                                 | Console screens, security model and design system                                  |
| [Security test matrix](security-test-matrix.md)           | Which tests cover which security property                                          |
| [Status](status.md)                                       | Features and known limitations                                                     |

## Get help

- Found a bug or a gap in these docs? Open an issue or a pull request. See
  [CONTRIBUTING.md](../CONTRIBUTING.md).
- Found a security problem? Please don't open a public issue. Follow
  [SECURITY.md](../SECURITY.md).
