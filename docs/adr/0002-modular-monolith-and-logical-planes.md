# 0002 — Modular monolith with logical control/data planes

- **Status:** Accepted
- **Date:** 2026-10-23

## Context

The platform has administrative concerns (tenants, product identities,
credential references, policies, prompts, quotas, audit) and request-path
concerns (inference, retrieval, ingestion, async processing). The team is
small and there is no measured scale requirement that justifies a service
fleet.

## Decision

- One deployable **NestJS API** application plus a **worker** entrypoint in
  the same repository and package, added only when async work lands
  . Both import the same domain modules.
- Modules are organized by domain/capability, not by technical layer. Target
  modules (created only when a ticket needs them):

  | Module           | Plane          | Responsibility                                                    |
  | ---------------- | -------------- | ----------------------------------------------------------------- |
  | `platform-auth`  | control + data | Authenticate consuming products; build trusted `RequestContext`   |
  | `tenancy`        | control        | Product/customer tenants, resource scopes, authorization policies |
  | `credentials`    | control        | AI credential references and BYOK lifecycle                       |
  | `model-policy`   | control        | Model catalog, routing defaults, allowlists                       |
  | `prompts`        | control        | Versioned prompt templates and output schemas                     |
  | `ai`             | data           | Provider-neutral contracts, AI service, capability registry       |
  | `gateway`        | data           | `GatewayAdapter` port + adapters (`portkey`, `fake`)              |
  | `usage`          | data → control | Usage ledger, provider attempts, audit events                     |
  | `jobs`           | data           | Durable jobs and worker contracts                                 |
  | `capabilities/*` | data           | e.g. `capabilities/retrieval`                                     |
  | `observability`  | cross-cutting  | Logging, tracing, metrics, redaction                              |
  | `health`         | cross-cutting  | Liveness/readiness                                                |

- **Control plane vs data plane** is a logical separation: control-plane
  modules own writes to configuration; data-plane modules read configuration
  through exported services and never write it directly. Admin routes live
  under a separate route prefix (`/v1/admin/...`) with stricter scopes.
- Cross-module access only through a module's exported providers/public
  `index.ts`; no reaching into another module's internals or tables.
- No product-specific modules (nothing named after one product's clients or
  domain objects) in the platform core.

## Alternatives considered

- Microservice per capability — operational overhead and distributed
  transactions without a demonstrated need.
- Separate control-plane and data-plane deployables now — possible later
  because the module boundaries already separate them.

## Consequences

- Single build, single migration stream, simple local development.
- Module boundaries must be enforced by convention, review and lint rules
  (ESLint import boundaries enforce the gateway rule).

## Revisit when

- Data-plane load needs independent scaling from admin traffic.
- A capability needs a different runtime (e.g. Python-only OCR/ML library).
- Deploy cadence of one area is blocked by another.
