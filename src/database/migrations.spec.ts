import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../test/support/database.js';
import { MIGRATIONS_FOLDER } from './migrate.js';

describe('migrations', () => {
  let database: TestDatabase;

  beforeEach(async () => {
    database = await createTestDatabase();
  });

  afterEach(async () => {
    await database.close();
  });

  it('apply from scratch and record every migration file', async () => {
    const files = readdirSync(MIGRATIONS_FOLDER).filter((f) => f.endsWith('.sql'));
    const applied = await database.client.query<{ count: number }>(
      'select count(*)::int as count from drizzle.__drizzle_migrations',
    );
    expect(applied.rows[0]?.count).toBe(files.length);
  });

  it('are idempotent when re-run', async () => {
    await migrate(drizzle({ client: database.client }), { migrationsFolder: MIGRATIONS_FOLDER });
    const tables = await database.client.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' order by tablename",
    );
    expect(tables.rows.map((r) => r.tablename)).toEqual([
      'access_grants',
      'admin_audit_events',
      'admin_product_access',
      'admin_recovery_codes',
      'admin_sessions',
      'ai_attempts',
      'ai_credentials',
      'ai_idempotency_keys',
      'ai_inflight_leases',
      'ai_requests',
      'audit_events',
      'billing_policies',
      'customer_tenants',
      'external_identities',
      'jobs',
      'model_policies',
      'organization_admissions',
      'organization_invitations',
      'organization_memberships',
      'organizations',
      'platform_admins',
      'platform_api_keys',
      'policy_snapshot_dirty',
      'policy_snapshots',
      'product_tenants',
      'prompt_versions',
      'retrieval_chunks',
      'retrieval_documents',
      'usage_counters',
      'usage_quotas',
    ]);
  });

  it('every tenant-owned table carries the owner-scope columns', async () => {
    const columns = await database.client.query<{ table_name: string; column_name: string }>(
      "select table_name, column_name from information_schema.columns where table_schema = 'public'",
    );
    const has = (table: string, column: string) =>
      columns.rows.some((c) => c.table_name === table && c.column_name === column);
    for (const column of ['product_tenant_id', 'customer_tenant_id', 'resource_type', 'resource_id']) {
      expect(has('audit_events', column)).toBe(true);
    }
    for (const table of ['customer_tenants', 'access_grants', 'platform_api_keys']) {
      expect(has(table, 'product_tenant_id')).toBe(true);
    }
  });

  it('contain no destructive statements (forward-only, additive)', () => {
    for (const file of readdirSync(MIGRATIONS_FOLDER).filter((f) => f.endsWith('.sql'))) {
      const sql = readFileSync(join(MIGRATIONS_FOLDER, file), 'utf8');
      // Destructive changes need an expand/contract plan and an explicit review (docs/persistence.md).
      expect(sql, file).not.toMatch(/\b(drop\s+table|drop\s+column|truncate)\b/i);
    }
  });
});
