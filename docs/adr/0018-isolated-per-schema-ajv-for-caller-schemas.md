# 0018 — Compile each caller-supplied JSON Schema in its own Ajv instance

- **Status:** Accepted
- **Date:** 2026-11-03

## Context

Structured output is validated server-side against a JSON Schema the **caller** supplies, either
inline (`responseFormat.schema` on `POST /v1/ai/invoke`) or stored with a prompt version
(`outputSchema`). Model output is untrusted, so every structured response is checked. Originally all
schemas from all products were compiled by one module-level Ajv 8.20.0 instance with default options,
behind a 500-entry LRU of compiled validators and a 64 KiB size cap. Reproduced locally with dummy
tenants in a sandbox (2026-10-28):

- **Unbounded retention.** Ajv keeps every compiled schema and every `$id` for the life of the process;
  the LRU evicted only its own map. 600 requests rejected for an unknown capability (before any quota,
  ledger or provider work) grew Ajv's cache by 600.
- **Cross-product interference.** A second product reusing an `$id` was rejected, and a `$ref` to another
  product's `$id` resolved to that product's schema. A stored prompt schema with an `$id` stopped
  recompiling once 500 other schemas evicted it, so every later invoke failed with a 500 after the paid
  gateway call.
- **Quadratic compile cost.** Ajv's default `inlineRefs` copies a referenced definition's code at every
  `$ref`. An 8.3 KB schema generated 7.6 M characters and compiled in about 16 s; 16.5 KB took about 64 s.
  One `POST /v1/prompts` blocked the Node event loop for 8.2 s (8 KB) and 59.5 s (16 KB), stalling every
  tenant on that process. With `inlineRefs: false` the same schemas compiled in under 160 ms.

## Decision

- Each distinct schema (keyed by a SHA-256 of its JSON) is compiled by **its own short-lived Ajv
  instance** with `strict: true`, `inlineRefs: false` and `addUsedSchema: false`. Only the resulting
  validator function is kept, in the existing bounded LRU (500), so eviction frees everything.
- Schemas are therefore **self-contained**: a `$ref` to another schema's `$id` is invalid and rejected
  as `InvalidOutputSchemaError`; the same `$id` in two products is harmless.
- The 64 KiB size cap and the non-echoing error messages stay.

Measured cost (sandbox, Node 22.22, Ajv 8.20.0, 2026-11-03, small schema): about 5 ms to build an
instance and compile versus about 0.4 ms on a shared instance. It is paid only on a cache miss.

## Alternatives considered

- Keep one shared Ajv and call `removeSchema` on eviction: `$id` collisions between schemas cached at the
  same time remain, and Ajv's object-keyed cache needs separate care.
- Reject `$id` and `$ref` in caller schemas: breaks legitimate schemas and does not bound compile cost.
- Compile in a worker thread with a deadline: keeps the request thread free but adds moving parts. It
  stays an option (below).

## Consequences

- No schema namespace is shared between tenants, and memory held by schemas is bounded by the LRU.
- Compile cost is roughly linear in schema size, but still **synchronous on the request thread**: a
  64 KB many-property schema took about 1.6 s in the audit, so a request can still occupy the process for
  seconds.
- **Open question (unverified, not decided here):** caller `pattern` keywords run as backtracking regexes
  on model output. Locally, 26 characters of non-matching output stalled the process for about 0.6 s,
  and cost grows exponentially. Whether a real provider can return output that violates a pattern is not
  visible in source. The lead is recorded as needs-validation; the options are restricting `pattern` or
  adopting a linear-time regex engine (a new dependency, so it needs its own ADR).
- Tests: `src/ai/contracts/structured-output.spec.ts` (same-`$id` independence, no cross-schema `$ref`,
  recompile after eviction, linear generated code).

## Revisit when

- Compile latency at the 64 KiB cap matters: lower `MAX_OUTPUT_SCHEMA_BYTES` or compile in a worker
  thread with a deadline.
- The regex lead is confirmed: restrict `pattern` or adopt a linear-time engine.
