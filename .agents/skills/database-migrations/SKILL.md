---
name: database-migrations
description: Use when adding or changing database tables, columns, indexes or repositories in Praetor LLM — covers tenant-owned table conventions, TenantScope-first repositories, drizzle-kit migrations, review rules and isolation tests.
---

# Database schema, repositories and migrations

Full guide: `docs/persistence.md`. Decisions: ADR 0008 (PostgreSQL + Drizzle), ADR 0003
(tenancy), ADR 0013 (no original files).

## When to use

- New or changed table, column, index or constraint.
- New repository or query on tenant-owned data.

## Steps

1. **Schema:** put it in `src/<module>/<name>.schema.ts`, owned by one module.
   - Tenant-owned tables spread `ownerScopeColumns()`, add `resourceScopeCompleteCheck()` and
     an FK to `product_tenants`.
   - Add check constraints for enums and formats.
   - Schema files may import another module's schema file only for foreign keys.
2. **Repository:** `src/<module>/<name>.repository.ts`, an `@Injectable()` class that injects
   `DATABASE`.
   - Every method on tenant-owned data takes `scope: TenantScope` first and filters with
     `ownerScopeWhere(table, scope)`. Updates and deletes include it in `where`.
   - Control-plane methods call `assertProductLevel(scope, '<op>')`.
   - Never build a `TenantScope` from request input: use `tenantScopeFromContext(ctx)`.
3. **Migration:** run `pnpm db:generate`, open the new `drizzle/NNNN_*.sql` and review it:
   - additive only;
   - no `DROP TABLE`, `DROP COLUMN` or `TRUNCATE` (a test enforces this);
   - indexes on large tables need `CONCURRENTLY` in a hand-written migration.

   Never edit an applied migration.

4. **Secrets:** no raw provider keys, gateway secrets or plaintext API keys in any column. Store
   opaque references and hashes only.
5. **Tests:** use `createTestDatabase()` from `test/support/database.ts` (PGlite, real
   migrations). Prove that cross-product, cross-customer and cross-resource
   reads/updates/deletes miss, and that `dumpAllRows()` contains no secret.
6. **Docs:** add the table to the tables list and the retention table in `docs/persistence.md`.

## Guardrails

- No RLS or new database without an ADR.
- Destructive changes follow expand/contract across releases.
- Runtime code never runs DDL. Migrations run only via `db:migrate` with the owner role.

## Validation

`pnpm check` passes. For risky migrations, also apply them to local PostgreSQL 16 (`pnpm db:up`,
then `db:migrate`) and check `pnpm db:generate` reports no pending changes.
