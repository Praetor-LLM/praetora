# Architecture Decision Records

Significant decisions for Praetor LLM are recorded here as short ADRs
(context → decision → consequences → revisit triggers). ADRs are the source of
truth for architecture; code and agent artifacts follow them.

## Process

- Copy `template.md` to `NNNN-short-title.md` (next free number, never reused).
- Status is one of `Proposed`, `Accepted`, `Superseded by NNNN`, `Deprecated`.
- Do not rewrite an accepted ADR to change a decision. Add a new ADR that
  supersedes it and update the old one's status line only.
- Mark anything not verified as an **open question** instead of guessing.

## Index

| ADR                                                                    | Title                                                                    | Status                                                         |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------- |
| [0001](0001-standalone-repository-nestjs-and-toolchain.md)             | Standalone repository, NestJS and toolchain                              | Accepted                                                       |
| [0002](0002-modular-monolith-and-logical-planes.md)                    | Modular monolith with logical control/data planes                        | Accepted                                                       |
| [0003](0003-tenant-context-and-platform-authentication.md)             | Hierarchical tenant context and platform authentication                  | Accepted (allowances refined by 0016; key prefix set by 0022)  |
| [0004](0004-provider-neutral-ai-contracts.md)                          | Provider-neutral AI contracts behind gateway adapters                    | Accepted                                                       |
| [0005](0005-portkey-integrations-and-providers-byok.md)                | Portkey Integrations + Providers for BYOK; no legacy Virtual Keys API    | Accepted                                                       |
| [0006](0006-credential-ownership-vs-usage-payer.md)                    | Credential ownership is separate from usage payer                        | Accepted (credential fallback made narrow-only by 0016)        |
| [0007](0007-platform-usage-ledger.md)                                  | Platform-owned usage ledger independent of gateway analytics             | Accepted                                                       |
| [0008](0008-persistence-storage-queue-vector-telemetry.md)             | PostgreSQL, Drizzle, object storage, pg-boss, pgvector and OpenTelemetry | Accepted (storage deferred by 0013; queue superseded by 0014)  |
| [0009](0009-configuration-secrets-and-deployment.md)                   | Configuration, secrets handling and deployment model                     | Accepted (target in 0012)                                      |
| [0010](0010-agent-artifacts-canonical-source.md)                       | Canonical agent artifacts synchronized to Cursor and Claude Code         | Accepted                                                       |
| [0011](0011-esm-typescript-6-and-vitest.md)                            | Native ESM, TypeScript 6.0 and Vitest                                    | Accepted                                                       |
| [0012](0012-render-and-gcp-deployment.md)                              | Render as a reference deployment; GCP for optional cloud services        | Accepted (storage deferred by 0013)                            |
| [0013](0013-no-original-file-storage.md)                               | No original-file storage; products remain the source of truth            | Accepted                                                       |
| [0014](0014-postgres-job-table-instead-of-pg-boss.md)                  | Tenant-scoped PostgreSQL job table instead of pg-boss                    | Accepted (fairness and admission control refined by 0017)      |
| [0015](0015-no-row-level-security-for-now.md)                          | Do not adopt PostgreSQL row-level security for now                       | Accepted                                                       |
| [0016](0016-allowances-and-customer-policies-only-narrow-authority.md) | Key allowances and customer policies only narrow authority               | Accepted (refines 0003 and 0006)                               |
| [0017](0017-fair-bounded-cancel-safe-job-queue.md)                     | Fair, bounded and cancel-safe shared job queue                           | Accepted (refines 0014; upholds 0013)                          |
| [0018](0018-isolated-per-schema-ajv-for-caller-schemas.md)             | Compile each caller-supplied JSON Schema in its own Ajv instance         | Accepted                                                       |
| [0019](0019-web-console-static-spa-over-public-api.md)                 | Web console as a static SPA over the public API                          | Proposed (operator area replaced by 0020; key sign-in by 0021) |
| [0020](0020-platform-administrator-identity-and-admin-api.md)          | Platform administrator identity and admin API                            | Proposed (refines 0003; header and cookie names in 0022)       |
| [0021](0021-console-users-and-product-consoles.md)                     | Console users and product consoles                                       | Proposed (refines 0020, 0003, 0019; names in 0022)             |
| [0022](0022-praetor-llm-brand-and-identifiers.md)                      | Brand name Praetor LLM and machine-facing identifiers                    | Accepted (names used in 0003, 0012, 0015, 0020, 0021)          |
| [0023](0023-data-plane-snapshot-contract-go-deferred.md)               | Data plane isolated behind a snapshot contract; Go router deferred       | Proposed (refines 0001, 0002, 0007; HTTP adapter now Fastify)  |
| [0024](0024-self-hosted-litellm-gateway-adapter.md)                    | Self-hosted LiteLLM proxy as a second gateway adapter                    | Proposed (alongside 0005; refines 0004, 0012)                  |
| [0025](0025-products-create-their-own-customers.md)                    | Products create their own customer tenants                               | Proposed (refines 0003, 0020)                                  |
| [0026](0026-multimodal-input-in-text-generate.md)                      | Multimodal (image and document) input in `text.generate`                 | Accepted (refines 0004; relates to 0013, 0027)                 |
| [0027](0027-opt-in-pii-mode.md)                                        | Opt-in PII mode for requests containing personal data                    | Accepted (relates to 0026)                                     |
| [0028](0028-reasoning-effort-control.md)                               | Provider-neutral control of reasoning effort                             | Accepted (relates to 0004)                                     |
| [0029](0029-pii-redaction-before-gateway.md)                           | PII redaction before the gateway                                         | Accepted (relates to 0026, 0027)                               |
| [0030](0030-organization-access.md)                                    | Organization ownership and delegated administration                      | Accepted (refines 0020, 0021)                                  |
| [0031](0031-live-governance.md)                                        | Live organization governance                                             | Accepted (refines 0023, 0030)                                  |
| [0032](0032-web-search-fetch-and-answers.md)                           | Web search, page fetching and web answers                                | Accepted (relates to 0004, 0024, 0029)                         |
| [0033](0033-organization-host.md)                                      | Embedding and organization administration                                | Accepted                                                       |
| [0034](0034-serve-the-console-from-the-api-image.md)                   | Serve the web console from the API image                                 | Accepted (refines 0002, 0012, 0019)                            |
