---
name: observability-redaction
description: Use when adding logs, spans, metrics or gateway metadata in Praetor LLM, or when touching anything that could carry prompts, documents, outputs, keys or PII into telemetry — covers the telemetry facade, attribute allowlist, metric cardinality and redaction tests.
---

# Observability and redaction

Guide: `docs/observability.md`. Decision: ADR 0008 (pino, OpenTelemetry via OTLP).

## Rules

1. **Logs:** use the Nest `Logger`. Pass structured objects with IDs, codes, counts and
   durations. Never prompts, documents, outputs, variables, request bodies, headers or keys.
   Error messages name the problem, not the value.
2. **Spans:** use `withSpan()` / `setSpanAttributes()` from
   `src/observability/telemetry/telemetry.ts`. Only keys in `SPAN_ATTRIBUTES` survive. To add a
   key, it must be an identifier, code, count or duration, and must be added to the allowlist
   with a test. Never record exception messages; record the `AiError.code`.
3. **Metrics:** use `platformMetrics`. Attributes stay low-cardinality: capability, outcome,
   provider, model, kind, type. No tenant, request, user or credential IDs; per-tenant numbers
   come from the usage ledger.
4. **Gateway metadata:** only `GatewayRequestMetadata` fields, as opaque IDs. Keep
   `x-portkey-debug: false` (Portkey "DO NOT TRACK") unless the owner explicitly enables content
   storage. LiteLLM gets no metadata at all (only `x-litellm-trace-id`); keep message logging off
   and prompts out of spend logs in `docker/litellm/config.yaml`.
5. **No auto-instrumentation** without an ADR. It captures URLs, headers and SQL.
6. **Secrets in config** use `Secret` (`src/config/secret.ts`).

## Tests

- Run the code path with obviously fake secrets and content, capture spans (in-memory exporter)
  and logs (`Logger.prototype` spies or a pino stream), and assert neither appears.
- Assert span attribute keys are a subset of `SPAN_ATTRIBUTES` and metric attributes contain no
  tenant IDs. See `test/telemetry.e2e-spec.ts`.
