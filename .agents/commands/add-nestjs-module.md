---
description: Scaffold a new NestJS domain module following Praetor LLM conventions.
argument-hint: module-name and purpose
---

Add the NestJS module described in the argument (Claude Code: `$ARGUMENTS`;
Cursor: the text typed after the command).

1. Confirm the request requires this module and that ADR 0002 lists it (or
   record an ADR first with the `adr-authoring` skill).
2. Follow the `nestjs-module` skill: create `src/<module>/` with module,
   service, controller (only if it exposes HTTP), Zod schemas and `index.ts`.
3. Register the module in `src/app.module.ts`.
4. Add unit tests next to the code and e2e tests under `test/` using
   `createTestApp`.
5. Update `docs/concepts/architecture.md` if the module layout changes.
6. Run `/run-quality-checks` and report the real results.
