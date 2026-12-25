# Usage reconciliation mismatch

**Signals:** `requestsWithoutUsage` high in `GET /v1/usage/summary`; a product disputes usage;
gateway (Portkey or LiteLLM) totals differ from the ledger.

## Understand the counting (docs/usage-ledger.md)

- **Request counts** are logical requests, each counted once.
- **Token totals** sum every attempt, including retries and fallbacks, because the provider
  billed them.
- In the gateway, retries are separate requests with the same trace ID (the platform turns
  LiteLLM's own retries off, so every attempt is one of ours).
- `usage_source = 'unavailable'` means the provider reported no usage. The ledger stores no
  number and never estimates one silently.

## Investigate

1. Take the period and tenant from the report. List requests: `GET /v1/usage/requests`; for one
   request, `GET /v1/usage/requests/{id}` shows its attempts.
2. Compare per-attempt tokens with the gateway:
   - **Portkey:** filter logs by trace ID = request ID;
   - **LiteLLM:** its spend logs (`LiteLLM_SpendLogs` in `praetor-litellm-db`, no prompts
     stored). The request ID is sent as `x-litellm-trace-id`; matching spend-log rows by it is
     not verified yet, so also match by model and time.
3. Typical causes:
   - the gateway counts attempts while someone compared them with logical request counts;
   - a provider that does not report usage for some calls (`unavailable`);
   - requests cancelled mid-flight (the attempt is recorded, its usage may be missing);
   - clock or period boundaries (billing periods are UTC months).

## Resolve

- Explain using the ledger: it is the accounting source (ADR 0007). The gateway's numbers are
  complementary.
- A backfill of gateway-reported usage is not automated. If needed, it updates `ai_attempts`
  usage with `usage_source = 'gateway_reported'`, through a reviewed script.
- Never fabricate costs. Cost columns stay NULL without a reported or estimated source.
