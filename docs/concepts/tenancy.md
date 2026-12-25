# Tenancy

Praetor LLM serves many products, and each product serves many customers. Tenancy is how the
platform keeps all of them apart.

The installation creates the `default` [organization](../organizations.md) automatically.
Each organization owns products. A customer belongs to a product and has a separate
identity from the organization that administers it.

## The hierarchy

```mermaid
flowchart TD
    O["Organization<br/>default"] --> PT["Product tenant<br/>acme-app"]
    C1["Customer tenant<br/>globex"]
    C2["Customer tenant<br/>initech"]
    R1["Resource scope<br/>workspace / ws-1"]
    PT --> C1
    PT --> C2
    C1 --> R1
```

| Level               | What it is                                                                | Comes from                                    |
| ------------------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| **Organization**    | Administrative owner of a group of products                               | Stored ownership of the product               |
| **Product tenant**  | One product in one environment, such as `acme-app` in production          | Product key or authorized console session     |
| **Customer tenant** | A tenant within the product, such as a business client                    | `x-customer-tenant-id` header (a claim)       |
| **Resource scope**  | An optional, product-defined sub-scope, such as a workspace or collection | `x-resource-type` + `x-resource-id` (a claim) |

Customers can have a parent customer, which lets a product model resellers and sub-accounts. The
names are deliberately generic: the platform doesn't know what your product calls these levels.

## Claims are validated, never trusted

Your backend tells the platform which customer and resource it is acting for, with headers. The
platform treats them as **claims** and checks each one before any data is read:

1. The customer must exist **under the key's product** and be active.
2. If the key is limited to some customers, the customer must be one of them.
3. If the key is limited to some resource types, the resource type must be one of them.

Another product's customer looks exactly like a customer that doesn't exist. Every failure
returns the same generic `403 tenant_context_denied`, so a caller can't probe for other tenants.

> [!TIP]
> Call `GET /v1/context` with your headers to see exactly what the platform resolved.

## What each level can see

Every tenant-owned record (credentials, prompts, policies, documents, vectors, jobs, usage, audit
events) is stamped with its owner: product, customer and resource scope. Queries filter by the
caller's exact scope.

| Caller                             | Sees by default                     |
| ---------------------------------- | ----------------------------------- |
| Product-level (no customer)        | Product-level records only          |
| Customer `globex`                  | `globex`'s records only             |
| Customer `globex`, resource `ws-1` | Records in that resource scope only |

**The hierarchy grants nothing by itself.** A product-level caller can't read a customer's
records, and a parent customer can't read its children's, unless an explicit **access grant**
allows it. A record owned by someone else returns `404`, as if it didn't exist.

Some features deliberately look upward:

- **Prompts:** a customer finds its own prompts first, then the product's shared prompts.
- **Model policy:** a customer's policy can only narrow the product's.
- **Credentials:** a customer request can use the product's provider key only if the product's
  policy enables `credentialFallback: product` and the customer hasn't opted out.

## Access grants

An access grant gives one level explicit access to another, for listed actions. For example, to
let the product's own back office report usage for all its customers:

| Field                     | Value            | Meaning                       |
| ------------------------- | ---------------- | ----------------------------- |
| `granteeCustomerTenantId` | `null`           | Product-level callers         |
| `targetCustomerTenantId`  | `*`              | Every customer of the product |
| `actions`                 | `["usage:read"]` | Only reading usage            |

Grants are managed by platform users in the console (**Products › Access grants**), through the
admin API, or with `admin grant:create`. See the
[authorization rules](../tenancy-and-authorization.md#record-level-authorization) for every case.

## Background work keeps the same boundaries

A job stores a reference to the trusted context that created it, never tenant fields it would
trust. When the job runs, the platform re-validates that context: if the key was revoked, the
customer suspended, or the console user lost access, the job fails instead of running.

## Learn more

- [Authentication](authentication.md): how keys and console users are verified.
- [Tenancy and authorization internals](../tenancy-and-authorization.md)
- [ADR 0003: Tenant context and platform authentication](../adr/0003-tenant-context-and-platform-authentication.md)
