# Suspected cross-tenant data exposure

Treat as a security incident. Page immediately.

## Contain (first hour)

1. **Stop the path:**
   - if one API key is involved, revoke it with `key:revoke`;
   - if a feature is involved, roll back to the last good image;
   - if retrieval is involved, consider disabling the product's `documents:read` scope by
     issuing narrower keys.
2. **Preserve evidence:** note request IDs, correlation IDs, job IDs and times. Do not copy
   customer content into tickets.
3. **Restrict access** to logs and the database to the incident team.

## Investigate

- **Who accessed what?**
  - audit events: `GET /v1/audit-events`, or the `audit_events` table by product and time;
  - the usage ledger (`ai_requests` by `api_key_id`, actor and owner scope);
  - job owner scopes;
  - retrieval document scopes.
- **Reproduce with a test first.** Every storage path has cross-tenant tests
  (docs/security-test-matrix.md). Write the failing test that matches the report, then fix it.
- **Check structural guards:** `test/security/schema-isolation.e2e-spec.ts` and
  `route-protection.e2e-spec.ts` must pass. A new table or route without scoping fails them.
- **Common root causes to check:**
  - a repository query without `ownerScopeWhere`;
  - a scope built from request input instead of `tenantScopeFromContext`;
  - a grant with a too-broad target (`*`);
  - a job using payload tenant fields.

## Notify and follow up

- Follow the contractual and legal notification duties for affected tenants. This document makes
  no compliance claims; involve the person responsible for the deployment.
- Ship the fix with the regression test. Add the scenario to docs/security-test-matrix.md.
- Rotate any secret that could have been exposed (docs/operations/secrets-rotation.md).
