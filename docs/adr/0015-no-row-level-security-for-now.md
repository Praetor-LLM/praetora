# 0015 — Do not adopt PostgreSQL row-level security for now

- **Status:** Accepted (role names renamed by 0022)
- **Date:** 2026-10-26

## Context

Tenant isolation is enforced in the application (ADR 0003, docs/persistence.md):

- the branded `TenantScope` is the only way to build tenant filters;
- `ownerScopeWhere` matches the owner scope exactly;
- a structural test checks every tenant table for owner-scope columns;
- cross-tenant tests cover every storage path, and a canary sweep checks logs and responses
  (docs/security-test-matrix.md).

ADR 0003 and ADR 0008 allow row-level security (RLS) as optional defense in depth, but only
through an ADR with tests. The security test matrix lists "no database RLS" as an accepted
residual risk. This ADR evaluates it with a prototype.

**What a policy can express.** There are 11 tenant-owned tables. Several legitimate reads cross
the boundary between customers or tenants:

- **Within one product:**
  - customers inherit product-level prompts, model policies and credentials (with
    `credentialFallback`);
  - product-wide quotas count every customer's usage;
  - reports across customers are allowed with an explicit grant (`productWideAccess`).
- **Across all tenants (system tasks):**
  - worker job claims (`FOR UPDATE SKIP LOCKED`) and lease reclaim (`reclaimExpired`);
  - credential reconciliation;
  - audit purge.

A policy that reproduced customer and resource scoping would have to duplicate the grant and
inheritance model in SQL. The practical policy is **product-level only**: customer and resource
isolation, where hierarchy and grants make mistakes most likely, would stay in the application.
System tasks would need a bypass, either a session flag or a separate `BYPASSRLS` role.

**Prototype.**

- **Setup:**
  - PostgreSQL 16 on localhost, connecting as the least-privilege `praetor_app` role, which does
    not own the tables, so policies apply;
  - one table (`audit_events`) with the policy
    `product_tenant_id = current_setting('app.product_tenant_id', true)`;
  - 4,000 timed iterations of the same tenant-scoped `select … limit 20`;
  - run twice on 2026-10-26 with consistent results.

| Check                                                                         | Result                                                                                   |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| No setting                                                                    | 0 rows (fails closed)                                                                    |
| Own product only, even without an application `WHERE`                         | 500 of 500 own rows, none of the other product's                                         |
| Insert of another product's row                                               | Rejected by `WITH CHECK` (SQLSTATE 42501)                                                |
| Transaction-local `set_config(..., true)`, then pooled reuse                  | No leak; the setting reads as empty on the next 10 requests                              |
| Session-level `set_config(..., false)` on a pooled connection                 | **Leaks** to the next request on that connection                                         |
| `set_config` inside a CTE of the same statement (single round trip)           | **0 rows.** The policy is not guaranteed to see the setting, so this pattern is unusable |
| Latency, current single statement (p50 / p95 / p99)                           | 0.36–0.38 / 0.55–0.64 / 0.82–0.98 ms                                                     |
| Latency, RLS with `begin` + `set_config` + query + `commit` (p50 / p95 / p99) | 0.82 / 1.25–1.29 / 1.87–2.27 ms                                                          |

- **PGlite** (the test database) enforces RLS: in the prototype, a non-superuser role saw 0 rows
  without the setting and 1 with it. However, the tests connect as the superuser `postgres`,
  which bypasses RLS. RLS tests would need to switch every connection to a non-owner role
  (`set role`).

## Decision

Do not adopt RLS now. Application scoping stays the isolation control, backed by the existing
structural and cross-tenant tests.

The reasons, from the evidence:

1. **Cost on every query.** The only safe pattern is a transaction per repository call: four
   round trips instead of one. That is about 2.2× the p50 latency on localhost. On a networked
   database each extra round trip adds the network round-trip time, about three per query.
   - The alternative is one transaction per HTTP request. That holds a pooled connection for the
     whole request, including multi-second provider calls, so `DATABASE_POOL_MAX` (default 10)
     would cap concurrent AI requests per process.
2. **Limited coverage.** A practical policy enforces the product boundary only. Customer and
   resource isolation, where hierarchy, grants and inheritance make mistakes most likely, would
   still depend on the application code that is tested today.
3. **New privileged paths and failure modes.**
   - System tasks would need an RLS bypass.
   - A session-level `SET` silently leaks tenant context between pooled requests.
   - The obvious single-round-trip optimisation silently returns no rows.
   - Each of these needs its own guardrails and tests, which is more surface than the defect
     class RLS would catch.
4. **Test impact.** Every RLS test would need a non-superuser role in PGlite, and repository
   tests would have to run inside transactions that set the tenant.

## Alternatives considered

- **Product-level RLS with a transaction per query:** works and fails closed, but carries the
  latency, bypass and coverage costs above.
- **Full RLS reproducing customer, resource, grant and inheritance rules:** duplicates the
  authorization model in SQL, and two sources of truth can drift.
- **A transaction per HTTP request:** holds connections across provider calls and exhausts the
  pool.
- **A separate database or schema per tenant:** heavy operational cost with no
  current requirement (ADR 0002, ADR 0008).

## Consequences

- Isolation keeps relying on `TenantScope` and `ownerScopeWhere`, the structural schema test and
  cross-tenant tests on every new storage path (`testing-security` skill). Reviews of new
  repositories must keep checking for raw SQL that skips the scope filter.
- `docs/security-test-matrix.md` keeps the residual-risk row and points to this ADR.
- If a revisit trigger fires, repeat the measurement with the setup described above.

## Revisit when

- A cross-tenant defect reaches review or production despite the existing tests.
- Code outside the repository layer needs to query tenant tables: reporting tools, ad-hoc SQL
  access, or third-party integrations.
- A customer or regulatory requirement asks for isolation enforced by the database.
- The connection model changes so that per-request transactions are cheap, for example a
  tenant-pinned pool or a gateway that sets tenant context.
