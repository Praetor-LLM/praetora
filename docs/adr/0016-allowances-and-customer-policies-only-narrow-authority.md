# 0016 — Key allowances and customer policies only narrow authority

- **Status:** Accepted (refines ADR 0003 and ADR 0006)
- **Date:** 2026-11-03

## Context

ADR 0003 says a tenant claim is validated against the authenticated key: the customer
"must exist under the authenticated product tenant and the key must be allowed to act for it". Keys
carry `allowedCustomerTenantIds` and `allowedResourceTypes` (`null` = unrestricted). The
implementation applied those allowances only **when the matching claim header was present**.
Reproduced locally with dummy tenants in a sandbox (2026-10-28):

- A key restricted to `cust-a` that omitted `x-customer-tenant-id` resolved to a **product-level**
  context. With a product-level `*` `usage:read` grant it read `cust-b`'s usage, and with
  `billing:manage` it overwrote the product billing policy that `cust-b` inherits. Naming `cust-b`
  was correctly refused with 403, so the restriction was real only for callers that named a customer.
  `allowedResourceTypes` was bypassed the same way.
- A customer-level model policy could set `credentialFallback: product` while the product policy said
  `none`, so the customer's inference was routed to the product's BYOK credential and provider spend.
  The service comment ("customer policies can only narrow") and `docs/operations/gateway-and-byok.md`
  said otherwise. `allowedModels` was already narrow-only.

## Decision

1. **Allowances are an upper bound on the resolved context, not a filter on claims that happen to be
   present.**
   - A key with non-null `allowedCustomerTenantIds` must carry an allowed `x-customer-tenant-id`. It can
     never resolve to a product-level context.
   - A key with non-null `allowedResourceTypes` must carry a resource claim of an allowed type.
   - `null` still means unrestricted; an empty list allows nothing.
   - Enforcement stays in the single resolver (`TenantContextResolver`). Job execution re-validates
     through the same resolver, so a queued job from such a key is rejected at execution as well.
2. **Anything a customer sets can only narrow what the product allows.** For credential fallback, the
   effective value is `product` only if the product policy sets `product` **and** the customer has not
   set `none`. Saving a customer policy that opts in when the product has not is rejected (400
   `invalid_model_policy`).

## Alternatives considered

- Keep allowances as claim filters and document the omission case: leaves a one-header bypass of an
  explicit control.
- Carry the allowances in `RequestContext` and re-check at every caller-supplied selector (for example
  the usage `customerTenantId` query): more code paths to keep correct. Rejected for now because the
  resolver is the one place every request and job passes through. It remains a defence-in-depth option.
- Let `[]` mean "product level only": an extra meaning for an empty list; if needed, model it as an
  explicit allowance instead.

## Consequences

- **Breaking for keys that relied on omission.** They now get the generic 403 on every request. Issue an
  unrestricted key (or a separate one) for product-level calls.
- Jobs already queued by such a key fail at execution with `context_rejected:customer_not_allowed`.
- Test fixtures gain a `customerLimited` key and `limitedKeyHeaders()`, and new tests cover the omitted
  header on read, write and job paths.
- **Open question (not decided here):** a customer-level caller can still set its own quota and billing
  policy, which may be looser than the product's values (for example removing its own quota, or choosing
  the payer label). The audit flagged this as a design question, not a boundary violation.

## Revisit when

- A restricted key legitimately needs product-level access: add an explicit allowance for it.
- Customer-set quotas or billing policy must be bounded by the product's values.
