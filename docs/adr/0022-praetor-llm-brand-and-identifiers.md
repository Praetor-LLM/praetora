# 0022 — Brand name Praetor LLM and machine-facing identifiers

- **Status:** Accepted
- **Date:** 2026-12-10
- **Refines:** ADRs 0003, 0012, 0015, 0020 and 0021 (names only)

## Context

Callers, browsers, databases and deployments depend on names the platform chooses: the API key
prefix, request headers, the session cookie, and database and service names. These are contracts.
They should follow the product name, be consistent with each other, and change rarely.

## Decision

Use **Praetor LLM** as the product name everywhere: documentation, the web console, agent
instructions and code. Machine-facing names use `praetor`, or `prt` where length matters:

| What                                | Name                               |
| ----------------------------------- | ---------------------------------- |
| Platform API key prefix (ADR 0003)  | `prt_<env>_<keyId>_<secret>`       |
| Admin request header (ADR 0020)     | `x-praetor-admin`                  |
| Product-console header (ADR 0021)   | `x-praetor-product`                |
| Session cookie (ADR 0020)           | `__Host-praetor_admin`             |
| Database and roles (ADR 0015)       | `praetor`, `praetor_owner`, `_app` |
| Render resources (ADR 0012)         | `praetor-db`, `-api`, `-worker`    |
| Package, service and telemetry name | `praetor-llm`                      |

## Alternatives considered

- Neutral, unbranded identifiers — harder to recognise in logs, headers and secret scanners.
- A long key prefix (`praetor_`) — adds length to every key without making it clearer.

## Consequences

- API keys are recognisable by prefix, which lets secret scanners match them.
- Changing any of these names later is a breaking change: keys would have to be re-issued, console
  users would sign in again, and databases and services would need migrating.

## Revisit when

- The product is renamed: then plan a compatibility period, because deployments hold keys.
