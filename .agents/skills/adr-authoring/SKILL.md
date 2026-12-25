---
name: adr-authoring
description: Use when a change introduces, alters or reverses an architectural decision (framework, data store, dependency, tenancy model, gateway usage, deployment) and an ADR in docs/adr/ must be written or superseded.
---

# ADR authoring

## When to use

- Adding infrastructure or a significant dependency.
- Changing module boundaries, tenancy/authz model, credential handling,
  gateway usage, persistence, queue, telemetry or deployment.
- Deviating from an existing ADR.

## Steps

1. Read `docs/adr/README.md` and the ADRs your change touches.
2. Copy `docs/adr/template.md` to `docs/adr/NNNN-short-title.md` using the next
   unused number.
3. Fill in Context (with verified facts and dates), Decision, Alternatives
   (one line each), Consequences and concrete "Revisit when" triggers.
4. If it replaces an earlier ADR, set the old ADR's status to
   `Superseded by NNNN` — do not rewrite its content.
5. Add the ADR to the index table in `docs/adr/README.md`.
6. Reference the ADR from the pull request and, if the layout changes,
   update `docs/concepts/architecture.md`.

## Guardrails

- Keep it short (one page). Mark unverified facts as open questions.
- No secrets, internal hostnames or customer data in ADRs.
