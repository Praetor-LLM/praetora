# Elevated error rates

**Signals:** 5xx responses; `ai.requests{outcome="unknown"}`; `/health/ready` failing; error logs.

## Confirm

1. Readiness:
   - `GET /health/ready` returns 503 → database unreachable or slow;
   - check Render Postgres status and connections (`DATABASE_POOL_MAX` × instances against the
     plan limit).
2. Logs: filter level ≥ error and group by message. Every error carries a `correlationId` and,
   inside AI requests, `requestId`, `trace_id` and `code`.
3. Recent deploy? Compare the error onset with the deploy time.

## Mitigate

- **Bad deploy:** redeploy the previous image. Migrations are additive, so old code still works.
- **Database saturation:** reduce worker concurrency, scale down noisy job types, or upgrade the
  plan. Statement timeouts (`DATABASE_STATEMENT_TIMEOUT_MS`) prevent runaway queries.
- **`ai_unknown` spike:** usually the gateway (Portkey or LiteLLM) rejecting our platform key
  (docs/runbooks/invalid-revoked-credentials.md) or a gateway response we cannot parse. Check
  attempt outcomes in the ledger.

## Follow up

Add a test reproducing the failure before fixing it, then deploy.
