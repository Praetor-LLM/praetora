# Architecture, extension points and scale triggers

## Architecture at a glance

A NestJS modular monolith (ADR 0002) with one image and two processes: the API and the worker.
An optional third process serves only the data plane (`/v1/ai/*`, ADR 0023). PostgreSQL holds
everything stateful.

| Module                     | Responsibility                                                             | Docs                                              |
| -------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------- |
| `platform-auth`, `tenancy` | API keys, trusted tenant context, scopes, grants, `TenantScope`            | docs/tenancy-and-authorization.md                 |
| `credentials`              | BYOK lifecycle; keys live in the gateway (Portkey or LiteLLM)              | docs/credentials.md                               |
| `model-policy`             | Catalog, allowlists, defaults, fallbacks, credential binding               | docs/model-policy.md                              |
| `prompts`                  | Immutable prompt versions, rendering                                       | docs/prompts.md                                   |
| `data-plane`               | `/v1/ai/*`: snapshots in, gateway call, usage records out                  | docs/ai-contracts.md, docs/resilient-inference.md |
| `policy-snapshots`         | Compiles policy snapshots; follows credential rejections                   | docs/contracts/policy-snapshots.md                |
| `ai`                       | Contracts, `AiService` (engine for control-plane callers)                  | docs/ai-contracts.md                              |
| `gateway`                  | `GatewayAdapter` / `CredentialProvisioner` ports; Portkey, LiteLLM + fakes | docs/portkey-adapter.md, docs/litellm-adapter.md  |
| `usage`                    | Ledger reports, payer policy, quotas, audit access                         | docs/usage-ledger.md                              |
| `jobs`                     | Durable jobs, worker                                                       | docs/jobs.md                                      |
| `capabilities/retrieval`   | Embeddings, tenant-isolated RAG                                            | docs/retrieval.md                                 |
| `observability`            | Logs, traces, metrics, redaction                                           | docs/observability.md                             |

## Extension points

| Extension          | Port / registry                                                     | How                                                                                                                           |
| ------------------ | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Another AI gateway | `GatewayAdapter`, `CredentialProvisioner` (`src/gateway/`)          | Implement both, pass `describeGatewayAdapterContract()`, bind in `GatewayModule` from config (`/add-gateway-adapter` command) |
| Models             | `PLATFORM_MODELS` in `model-catalog.ts`                             | Reviewed PR; bump `CATALOG_VERSION`                                                                                           |
| New capability     | `CapabilityRegistry.register()`; a module under `src/capabilities/` | Provider-neutral input schema, scope, timeouts, size limit; route model calls through `AiService`                             |
| Background work    | `JobHandlerRegistry.register()`                                     | Implement `JobHandler` (parse, handle with signal); enqueue with `JobQueue`                                                   |
| Vector store       | `VectorStore` (`capabilities/retrieval/vector-store.ts`)            | Implement tenant-filtered `replaceDocument`/`query`/`deleteDocument`; bind `VECTOR_STORE`                                     |
| Queue backend      | `JobQueue` / `JobWorker` (ADR 0014)                                 | Replace the repository with pg-boss/SQS behind the same API                                                                   |
| Telemetry backend  | OTLP (`OTEL_EXPORTER_OTLP_ENDPOINT`)                                | Any OTLP collector; no code change                                                                                            |
| Object storage     | None (ADR 0013)                                                     | Reintroduce a `BlobStore` port per ADR 0012 only if a capability needs originals                                              |

There is no product-specific code in the platform core. Products configure behaviour through
policies, prompts and their own documents.

## Scale triggers (do not add these until a trigger fires)

| Component                                  | Trigger                                                                                                               | Next step                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Temporal / workflow engine                 | Multi-step durable workflows with resumable state, human approvals, compensation, hours-long execution (docs/jobs.md) | ADR; keep `JobQueue` for simple jobs                                              |
| Kafka / managed stream                     | Several independent consumers of usage or audit events, or ledger writes become a latency problem                     | ADR 0007 revisit: async ledger with an outbox                                     |
| Dedicated vector DB                        | p95 retrieval latency or index size beyond pgvector on the managed instance, after HNSW                               | Implement `VectorStore`                                                           |
| Agent runtime / framework (LangGraph etc.) | A capability needs tool use or multi-step planning that plain capabilities cannot express                             | ADR; keep tenant scope and policy enforcement in the platform                     |
| External secret manager                    | Centralized rotation or audit required, or platform-managed provider keys                                             | ADR (GCP Secret Manager per ADR 0012; Portkey secret references don't support it) |
| Service decomposition                      | Independent scaling or deployment needs that one image with two processes cannot meet, or team growth                 | Split along module boundaries (ports already exist)                               |
| Redis                                      | Rate limiting at a granularity PostgreSQL counting cannot sustain                                                     | ADR                                                                               |
