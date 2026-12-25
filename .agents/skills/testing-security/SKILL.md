---
name: testing-security
description: Use when adding a feature, table, endpoint, job type or capability to Praetor LLM and deciding which security, tenant-isolation and failure-mode tests it needs — maps the security test matrix and the shared test helpers.
---

# Security and failure-mode testing

Matrix: `docs/security-test-matrix.md`. Update it whenever you add a storage or access path.

## For every new tenant-owned path

1. **Cross-tenant denial:** another product, a sibling customer, and product level vs customer
   level, plus parent/child where it applies. Every read, list, update, delete, cancel and
   result path returns 404 and changes nothing.
2. **Schema:** use `ownerScopeColumns()` and `resourceScopeCompleteCheck()`, with an FK to
   `product_tenants`. `test/security/schema-isolation.e2e-spec.ts` fails otherwise.
3. **Routes:** `@RequireScopes()` on every handler. `test/security/route-protection.e2e-spec.ts`
   checks scopes and 401s automatically.
4. **Secrets and content:** add the feature to `test/security/canary-sweep.e2e-spec.ts` if it
   handles keys or customer content. Content may live only in the tables listed there.
5. **Limits and idempotency:** size limits answer 413 before any work is done. Duplicate
   submissions do not repeat side effects or usage records.

## Failure injection

- Gateway: `FakeGatewayAdapter.failNext(modelId, code, { times, retryAfterMs })`. Use the
  `fake/hang` model or the `gatewayHang` helper (`test/resilient-inference.e2e-spec.ts`) for
  deadlines and cancellation.
- Provisioning: `FakeCredentialProvisioner.failNext(op, kind, { partial })`.
- Jobs: `JobWorker.runOnce(now)` for deterministic execution; move `now` forward for backoff
  and leases.
- Portkey HTTP: `test/support/portkey-stub-server.ts`. LiteLLM HTTP: `test/support/litellm-stub-server.ts`.

## Rules

- No real provider calls in default runs. Live tests are opt-in (`PORTKEY_LIVE=1 pnpm test:live`;
  LiteLLM has no live suite) and print no secrets.
- Use obviously fake secrets (`sk-test-fake-…`). Assert they are absent from responses, logs
  (`Logger.prototype` spies), spans (in-memory exporter) and `dumpAllRows()`.
- Never weaken or skip a test to get green. Fix the cause.
