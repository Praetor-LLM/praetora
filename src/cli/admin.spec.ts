import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, dumpAllRows, type TestDatabase } from '../../test/support/database.js';
import { loadConfig } from '../config/index.js';
import { ApiKeyAuthenticator, PostgresProductApiKeyStore } from '../platform-auth/index.js';
import { trustedProductScope } from '../tenancy/index.js';
import { type AdminDeps, CliUsageError, createAdminDeps, runAdminCommand } from './admin.js';

describe('admin CLI', () => {
  const config = loadConfig({ NODE_ENV: 'test', PLATFORM_ENVIRONMENT: 'dev' });
  let database: TestDatabase;
  let deps: AdminDeps;
  let output: string[];
  const run = (line: string) => runAdminCommand(line.split(' '), deps);

  beforeEach(async () => {
    database = await createTestDatabase();
    output = [];
    deps = createAdminDeps(database.db, config, (l) => output.push(l));
  });

  afterEach(async () => {
    await database.close();
  });

  it('provisions a product, customer, grant and a working API key, auditing each change', async () => {
    await run('product:create p1');
    await run('customer:create p1 cust-a');
    await run('customer:create p1 cust-a-child --parent cust-a');
    await run('grant:create p1 --grantee product --target * --actions usage:read --include-resources');
    await run('key:issue p1 --name backend --scopes ai:invoke,usage:read --customers cust-a --expires-days 90');

    const plaintext = output.find((l) => l.startsWith('prt_dev_'))!;
    const authenticated = await new ApiKeyAuthenticator(
      new PostgresProductApiKeyStore(deps.apiKeys),
      config,
    ).authenticate(plaintext);
    expect(authenticated).toMatchObject({
      productTenantId: 'p1',
      scopes: ['ai:invoke', 'usage:read'],
      allowedCustomerTenantIds: ['cust-a'],
    });

    const events = await deps.audit.list(trustedProductScope('p1'));
    expect(events.map((e) => e.action).sort()).toEqual([
      'access_grant.created',
      'api_key.issued',
      'customer_tenant.created',
      'customer_tenant.created',
      'product_tenant.created',
    ]);
    expect(events.every((e) => e.actorId === 'operator-cli')).toBe(true);
    // The plaintext key is printed once and stored nowhere.
    expect(await dumpAllRows(database)).not.toContain(plaintext);
  });

  it('revokes keys only within the named product', async () => {
    await run('product:create p1');
    await run('product:create p2');
    await run('key:issue p2 --name other --scopes ai:invoke');
    const keyId = output.find((l) => l.startsWith('Issued API key'))!.split(' ')[3]!;
    await expect(run(`key:revoke p1 ${keyId}`)).rejects.toThrow(/not found for this product/);
    await run(`key:revoke p2 ${keyId}`);
    expect(output.at(-1)).toBe(`Revoked API key ${keyId}`);
  });

  it.each([
    ['unknown command', 'nope'],
    ['invalid id', 'product:create bad%id'],
    ['invalid status', 'product:status p1 deleted'],
    ['unknown scope', 'key:issue p1 --name x --scopes admin:*'],
    ['bad expiry', 'key:issue p1 --name x --scopes ai:invoke --expires-days 0'],
  ])('rejects %s', async (_label, line) => {
    await expect(run(line)).rejects.toBeInstanceOf(CliUsageError);
  });

  it('reconciles stuck credentials', async () => {
    await run('product:create p1');
    await database.client.query(
      "insert into ai_credentials (product_tenant_id, mode, provider, status, updated_at) values ('p1', 'customer_byok', 'openai', 'provisioning', now() - interval '1 hour')",
    );
    await run('credentials:reconcile');
    expect(output.at(-1)).toBe('Reconciled credentials: 1 marked failed, 0 deprovisioned, 0 errors');
    const rows = await database.client.query<{ status: string }>('select status from ai_credentials');
    expect(rows.rows).toEqual([{ status: 'failed' }]);
  });

  describe('platform administrators', () => {
    it('bootstraps the first owner once, with a one-time password that is never stored', async () => {
      await run('platform-admin:bootstrap root-admin');
      const password = output.at(-1)!;
      expect(password).toMatch(/^[A-Za-z0-9]{24}$/);
      const admin = (await deps.admins.findByUsername('root-admin'))!;
      expect(admin).toMatchObject({ role: 'owner', mustChangePassword: true, totpSecret: null });
      expect(admin.permissions).toContain('admins:manage');
      expect(await dumpAllRows(database)).not.toContain(password);
      await expect(run('platform-admin:bootstrap second')).rejects.toThrow(CliUsageError);
      await expect(run('platform-admin:bootstrap BAD!')).rejects.toThrow(CliUsageError);
    });

    it('break-glass reset removes the second factor, unlocks and revokes sessions', async () => {
      await run('platform-admin:bootstrap root-admin');
      const admin = (await deps.admins.findByUsername('root-admin'))!;
      await deps.admins.update(admin.id, { totpSecret: 'v1.a.b.c', mustChangePassword: false });
      await deps.admins.recordFailure(admin.id, 1, 60_000);
      await run('platform-admin:reset root-admin');
      const after = (await deps.admins.findByUsername('root-admin'))!;
      expect(after).toMatchObject({ totpSecret: null, mustChangePassword: true, failedAttempts: 0, lockedUntil: null });
      const trail = await deps.admins.listAudit({});
      expect(trail.map((e) => e.action)).toEqual(['admin.break_glass_reset', 'admin.bootstrapped']);
      await expect(run('platform-admin:reset nobody')).rejects.toThrow(CliUsageError);
    });
  });
});
