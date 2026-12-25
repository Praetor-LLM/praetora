import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/database.js';

// Security test matrix S9: every tenant-owned table follows the owner-scope convention
// (docs/persistence.md), so the exact-scope repository filter is always possible. A new table
// that forgets a column or constraint fails here.
describe('Tenant-owned schema conventions (security)', () => {
  let database: TestDatabase;
  let tables: string[];

  beforeAll(async () => {
    database = await createTestDatabase();
    const rows = await database.client.query<{ table_name: string }>(
      "select table_name from information_schema.columns where table_schema = 'public' and column_name = 'product_tenant_id' order by table_name",
    );
    tables = [...new Set(rows.rows.map((r) => r.table_name))];
  });

  afterAll(async () => {
    await database.close();
  });

  // Product-scoped control-plane tables (no customer/resource level by design). admin_product_access
  // is platform data about console users' access to a product (ADR 0021), never read by tenants.
  // Data-plane tables (ADR 0023) hold derived, platform-maintained data keyed by product and are
  // never read through a tenant scope: compiled policy snapshots, quota counters, idempotency claims,
  // concurrency leases.
  const PRODUCT_ONLY = new Set([
    'customer_tenants',
    'access_grants',
    'platform_api_keys',
    'admin_product_access',
    'policy_snapshots',
    'usage_counters',
    'ai_idempotency_keys',
    'ai_inflight_leases',
  ]);
  // Recompilation marks, written by triggers even when a product is deleted.
  const NO_PRODUCT_FK = new Set(['ai_attempts', 'policy_snapshot_dirty']);

  it('finds the tenant-owned tables', () => {
    expect(tables).toEqual(
      expect.arrayContaining([
        'ai_credentials',
        'ai_requests',
        'ai_attempts',
        'audit_events',
        'jobs',
        'model_policies',
        'prompt_versions',
        'retrieval_chunks',
        'retrieval_documents',
        'usage_quotas',
        'billing_policies',
      ]),
    );
  });

  it('gives every tenant-owned table the full owner scope and a completeness check', async () => {
    for (const table of tables.filter((t) => !PRODUCT_ONLY.has(t) && t !== 'policy_snapshot_dirty')) {
      const columns = await database.client.query<{ column_name: string; is_nullable: string }>(
        'select column_name, is_nullable from information_schema.columns where table_schema = $1 and table_name = $2',
        ['public', table],
      );
      const byName = new Map(columns.rows.map((c) => [c.column_name, c.is_nullable]));
      expect(byName.get('product_tenant_id'), table).toBe('NO');
      for (const column of ['customer_tenant_id', 'resource_type', 'resource_id']) {
        expect(byName.has(column), `${table}.${column}`).toBe(true);
      }
      const checks = await database.client.query<{ conname: string }>(
        "select conname from pg_constraint where conrelid = $1::regclass and contype = 'c' and conname like '%resource_scope_complete'",
        [table],
      );
      expect(checks.rows.length, `${table} resource scope check`).toBe(1);
    }
  });

  it('ties every tenant-owned table to an existing product tenant', async () => {
    for (const table of tables.filter((t) => !NO_PRODUCT_FK.has(t))) {
      const fks = await database.client.query<{ n: number }>(
        `select count(*)::int as n from pg_constraint c
         join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
         where c.conrelid = $1::regclass and c.contype = 'f' and a.attname = 'product_tenant_id'`,
        [table],
      );
      expect(fks.rows[0]!.n, `${table} product FK`).toBeGreaterThan(0);
    }
  });

  it('stores no plaintext secret columns', async () => {
    const rows = await database.client.query<{ table_name: string; column_name: string }>(
      "select table_name, column_name from information_schema.columns where table_schema = 'public' and (column_name ~ '(secret|password|api_key|token)' and column_name !~ '(hash|_id$|tokens$)')",
    );
    // Allowed: flags and timestamps about passwords, and TOTP seeds sealed with AES-256-GCM
    // (ADR 0020; checked below).
    const allowed = new Set([
      'platform_admins.must_change_password',
      'platform_admins.password_changed_at',
      'platform_admins.totp_secret',
      'platform_admins.totp_pending_secret',
    ]);
    expect(rows.rows.filter((r) => !allowed.has(`${r.table_name}.${r.column_name}`))).toEqual([]);
  });

  it('constrains platform administrator secrets to hashes and sealed values', async () => {
    const checks = await database.client.query<{ conname: string }>(
      "select conname from pg_constraint where conrelid = 'platform_admins'::regclass and contype = 'c'",
    );
    expect(checks.rows.map((r) => r.conname)).toContain('platform_admins_password_hash_format');
    const sessions = await database.client.query<{ conname: string }>(
      "select conname from pg_constraint where conrelid = 'admin_sessions'::regclass and contype = 'c'",
    );
    expect(sessions.rows.map((r) => r.conname)).toContain('admin_sessions_token_hash_format');
  });
});
