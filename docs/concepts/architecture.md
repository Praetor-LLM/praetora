# Architecture

Praetor LLM is a modular monolith: one NestJS (TypeScript) codebase that runs as an **API** process
and a **worker** process, both backed by one **PostgreSQL** database with pgvector. A provider-
neutral **gateway adapter** is the only code that talks to the AI gateway: managed Portkey or
a self-hosted LiteLLM proxy, chosen per deployment with `AI_GATEWAY`.

## Components

```mermaid
flowchart TB
    subgraph Clients
        PB["Product backends<br/>(API key)"]
        WC["Web console<br/>(user session)"]
    end
    subgraph API["API process"]
        AUTH["Authentication and<br/>tenant context"]
        MODS["Capabilities: AI, prompts,<br/>retrieval, credentials,<br/>model policy, usage, jobs"]
        ADMIN["Admin API<br/>/v1/admin"]
    end
    subgraph Worker["Worker process"]
        JOBS["Job runner<br/>(e.g. document ingestion)"]
    end
    DB[("PostgreSQL 16<br/>+ pgvector")]
    GA["Gateway adapter"]
    PK["AI gateway<br/>(Portkey or LiteLLM)"]
    PROV["AI providers"]

    PB --> AUTH
    WC --> AUTH
    WC --> ADMIN
    AUTH --> MODS
    MODS --> DB
    ADMIN --> DB
    JOBS --> DB
    MODS --> GA
    JOBS --> GA
    GA --> PK --> PROV
```

| Component       | Responsibility                                                                               |
| --------------- | -------------------------------------------------------------------------------------------- |
| API             | Authenticates every request, resolves the tenant, runs capabilities, serves the admin API    |
| Data plane      | `/v1/ai/*` inside the API, or optionally its own process; applies policy snapshots           |
| Worker          | Claims and runs durable jobs, such as document ingestion, fairly across products             |
| PostgreSQL      | Tenants, keys, credentials references, prompts, policies, ledger, audit, jobs and vectors    |
| Gateway adapter | Translates provider-neutral calls to the gateway, and gateway errors to platform error codes |
| AI gateway      | Portkey or LiteLLM: holds provider keys and forwards calls to providers                      |
| Web console     | A static single-page app served by the API at `/` (ADR 0034)                                 |

There is no Redis, message broker or object storage. Everything durable lives in PostgreSQL.

## Request lifecycle

What happens when a product calls `POST /v1/ai/invoke`:

```mermaid
sequenceDiagram
    autonumber
    participant P as Product backend
    participant A as API
    participant DB as PostgreSQL
    participant G as Gateway (Portkey or LiteLLM)
    P->>A: POST /v1/ai/invoke (API key, customer header)
    A->>DB: Authenticate key, validate customer claim
    A->>A: Validate request, check scope
    A->>A: Apply the policy snapshot: model, credential, quotas
    A->>DB: Admission: concurrency slot, idempotency key (only when needed)
    A->>G: Attempt with the chosen model and credential
    alt Rate limit, timeout or provider error
        A->>G: Bounded retry, or the next fallback model
    end
    A->>A: Validate output against the schema, if any
    A-->>P: Output, usage and attempts
    A--)DB: Ledger: request, attempts, tokens, payer (batched, after the response)
```

Every check before the gateway call (authentication, tenant, scope, policy, quota, idempotency)
runs without contacting a provider, so a rejected request costs nothing.

The AI routes (`/v1/ai/*`) form the **data plane**. They read policy as compiled, cached
snapshots instead of querying policy tables on each request, and write usage in batches outside
the request (ADR 0023). A policy change reaches them within milliseconds. They can also run as a
separate process (`node dist/data-plane-main.js`) behind path routing.

## Where data lives

| Data                     | Stored                                                                         | Never stored                        |
| ------------------------ | ------------------------------------------------------------------------------ | ----------------------------------- |
| Provider keys            | In the gateway; the platform keeps a reference and up to the last 4 characters | In the platform database or logs    |
| Platform API keys        | Key ID and a hash of the secret                                                | The secret                          |
| Prompts and model output | Prompt templates you save; output is returned, not kept                        | In logs, traces or the usage ledger |
| Documents (RAG)          | Chunk text and vectors                                                         | Original files                      |
| Usage                    | Per request and per attempt: model, tokens, payer, outcome                     | Prompt or output content            |
| Console users            | Password hash, encrypted authenticator secret, session hashes                  | Plaintext passwords or tokens       |

## Design principles

- **Tenant from the credential.** The product always comes from the API key. Everything else a
  caller sends is a claim to validate.
- **Provider neutrality.** Public contracts use platform model IDs (`openai/gpt-4o-mini`) and
  platform error codes. Gateway types never leave the adapter.
- **Fail closed.** Unknown fields, oversized inputs, invalid structured output and missing
  permissions are rejected, never silently corrected.
- **Private by default.** Prompts, documents, output and secrets are not logged.
- **No speculative infrastructure.** New infrastructure needs an architecture decision record
  ([ADRs](../adr/README.md)).

## Learn more

- [Tenancy](tenancy.md) and [Authentication](authentication.md)
- [Architecture and extension points](../operations/architecture-and-extension.md)
- [Architecture decision records](../adr/README.md)
