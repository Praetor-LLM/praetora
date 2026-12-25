# 0006 — Credential ownership is separate from usage payer

- **Status:** Accepted (credential fallback made narrow-only by 0016)
- **Date:** 2026-10-23

## Context

BYOK usually means the customer's provider account is billed directly, while
platform-managed keys incur platform cost. But exceptions exist (a product may
sponsor a customer's usage; a customer may pay the platform for
platform-managed usage), so inferring payer from credential mode is wrong.

## Decision

- `AICredential` has `mode` (`customer_byok` | `platform_managed`) and an
  `owner` (product tenant, or product tenant + customer tenant).
- **Payer** is resolved by a separate, configurable `BillingPolicy`
  (`provider_direct_to_customer` | `product_tenant` | `customer_tenant` |
  `platform`) at request time and recorded on each usage event.
- Credential **binding** decides which credential a request may use
  (customer-owned credential first if configured and allowed, otherwise an
  explicitly permitted fallback). Binding never crosses tenant boundaries.
- Platform quotas apply regardless of payer.
- Implement customer BYOK first; platform-managed credentials reuse the same
  abstraction.

## Consequences

- Usage ledger rows carry `credential_mode`, `credential_owner` and `payer`
  independently (ADR 0007).
- BYOK docs must state that the customer generally pays the provider directly,
  subject to provider terms.

## Revisit when

- A billing product is introduced (out of scope for the initial release).
