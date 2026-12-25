---
description: Add or change database schema with a reviewed, tenant-safe migration.
argument-hint: what the schema change is for
---

Make the schema change described in the argument (Claude Code: `$ARGUMENTS`; Cursor: the text
typed after the command).

1. Follow the `database-migrations` skill and read `docs/persistence.md`.
2. Edit or create the owning module's `*.schema.ts`. Use the owner-scope columns for
   tenant-owned data.
3. Run `pnpm db:generate`, then review the generated SQL in `drizzle/`. Confirm it is additive,
   has the intended constraints and indexes, and has no destructive statements.
4. Add or extend the repository with `TenantScope`-first methods, plus PGlite tests for
   cross-tenant reads/updates/deletes and secret absence.
5. Update the tables and retention lists in `docs/persistence.md`.
6. Run `/run-quality-checks` and report the real results, including the reviewed SQL.
