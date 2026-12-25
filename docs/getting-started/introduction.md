# Introduction

Praetor LLM is a self-hosted platform that gives every product in your company one API for AI. Your
products call the platform; the platform decides which model and whose provider key to use,
enforces limits, keeps tenants apart and records every request. Your products never talk to an
AI provider or gateway directly.

## Why use it

Building AI features into several products usually means each team re-solves the same problems:
storing customers' provider keys safely, choosing models, retrying failed calls, tracking usage
and cost, and making sure one customer can never see another's data. Praetor LLM solves them once.

| Without a platform                                    | With Praetor LLM                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------- |
| Each product stores provider keys in its own database | Keys go to the gateway once; the platform keeps only a reference  |
| Each product picks and hard-codes models              | Model policy per product and customer, changed without a deploy   |
| Retries and fallbacks written per product             | Bounded retries and policy-driven fallbacks for every call        |
| Usage scattered across provider dashboards            | One ledger: every request, attempt, token count and payer         |
| Tenant isolation re-implemented per feature           | Isolation enforced by the platform on every query, job and vector |

## Features

- **AI invocation.** Text generation, structured JSON output validated against a schema, and
  embeddings, through provider-neutral capabilities.
- **Bring your own key (BYOK).** Customers connect their own OpenAI, Anthropic, Google or
  Mistral key. It is never stored in the platform database, logged or returned.
- **Model policy.** Allow-lists, defaults and fallback models per product and per customer.
- **Prompt management.** Immutable, versioned prompt templates with typed variables.
- **Retrieval (RAG).** Document ingestion, vector search on PostgreSQL with pgvector, and
  answers with citations.
- **Resilience.** Deadlines, bounded retries, fallbacks, idempotency keys and cancellation.
- **Usage, quotas and billing.** A request ledger, daily and monthly quotas, and a payer recorded
  for every request.
- **Background jobs.** A durable, tenant-scoped job queue on PostgreSQL with a separate worker.
- **Audit trail.** Append-only, secret-free audit events for every change.
- **Web console.** A dark, modern UI for platform administrators and the users they invite, with
  a console for each product.
- **Security by default.** Tenant isolation, two-step verification for every console user, no
  secrets or prompts in logs.

## Who uses it

| Who                              | What they do                                                                      | How                           |
| -------------------------------- | --------------------------------------------------------------------------------- | ----------------------------- |
| **Platform team** (the operator) | Deploys the platform, onboards products, manages users and keys, watches health   | Web console, operator CLI     |
| **Product engineers**            | Call the API from their product's backend                                         | HTTP API with an API key      |
| **Product teams**                | Manage prompts, models, credentials, quotas and usage for their product           | Product console in the web UI |
| **Your products' customers**     | Use AI features and connect their own provider keys, inside your product's own UI | Never touch the platform      |

## Building blocks

```mermaid
flowchart LR
    subgraph Products["Your products"]
        A["Product A backend"]
        B["Product B backend"]
    end
    subgraph Platform["Praetor LLM"]
        API["HTTP API /v1"]
        W["Worker"]
        DB[("PostgreSQL + pgvector")]
        API --- DB
        W --- DB
    end
    Console["Web console"] -->|"user session"| API
    A -->|"API key"| API
    B -->|"API key"| API
    API -->|"gateway adapter"| GW["AI gateway (Portkey or LiteLLM)"]
    W -->|"gateway adapter"| GW
    GW --> P["OpenAI, Anthropic, Google, Mistral"]
```

- **[Organization](../organizations.md).** The team that administers a group of
  products. The CLI creates products under `default`.
- **Product tenant.** Each product (and environment) that calls the platform. Its API keys
  decide which product a request belongs to.
- **Customer tenant.** An optional tenant within a product, such as a business client. Customers' data, keys, prompts and documents are isolated from each other.
- **Resource scope.** An optional, product-defined sub-scope such as a workspace or a
  collection.
- **Capability.** A provider-neutral AI operation, such as `text.generate` or `text.embed`.
- **Credential.** A provider key owned by a product or a customer, held by the gateway.

Read [Tenancy](../concepts/tenancy.md) for how these fit together.

## What it is not

- **Not an AI gateway.** It uses one (managed Portkey or a self-hosted LiteLLM
  proxy) behind an adapter and adds tenancy, policy,
  accounting and isolation on top.
- **Not an end-user identity provider.** Your products authenticate their own users and tell the
  platform which customer they act for. The platform validates that claim.
- **Not a model host.** Models run at the providers.

## Next steps

- [Install](installation.md) the platform locally.
- Follow the [Quickstart](quickstart.md) to make your first request.
