---
description: Core project conventions for Praetor LLM — scope discipline, ADRs, verification and git hygiene.
alwaysApply: true
---

# Project conventions

- This is the standalone, product-agnostic Praetor LLM. Keep concepts that belong to one
  consuming product out of the platform core. Use generic terms: product tenant, customer tenant, resource
  scope, actor.
- Start from the request or GitHub issue and its acceptance criteria. Stay in scope; list
  out-of-scope findings as follow-ups instead of implementing them.
- `docs/adr/` is binding. If your change alters an architectural decision,
  write a new ADR (use the `adr-authoring` skill) before or with the code.
- Verify external facts (APIs, versions, limits) against primary sources and
  date them; otherwise record an open question. Never invent API behavior.
- Do not add dependencies or infrastructure without a need stated in an issue; prefer
  the stack chosen in ADR 0008.
- Keep `docs/concepts/architecture.md` accurate when you add or move modules.
- Commits are small and reference the issue when available. Never
  force-push, rewrite shared history or change remotes.
