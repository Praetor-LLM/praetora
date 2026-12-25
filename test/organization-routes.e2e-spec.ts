import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PostgresUsageLedger } from '../src/data-plane/index.js';
import { AdminAgent, seedAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';
import { usageAttempt, usageRecord } from './support/data-plane-fixtures.js';

// REV-02. Both products have real targets. A 404 from an absent key, grant or
// customer would otherwise conceal a missing ownership check.
describe('organization product routes', () => {
  let state: Awaited<ReturnType<typeof createTestApp>>;
  let delegate: AdminAgent;
  let owner: AdminAgent;
  const path = (product: string) => '/v1/admin/products/' + product;
  const grant = { granteeCustomerTenantId: null, targetCustomerTenantId: 'shared', actions: ['usage:read'] };
  const key = { name: 'integration', scopes: ['ai:invoke'] };
  const ids = new Map<string, { grant: string; key: string }>();
  const readForeign = async (suffix: string) => {
    const response = await owner.get(path('foreign') + suffix);
    expect(response.status).toBe(200);
    return response.body as unknown;
  };

  beforeAll(async () => {
    useAdminClock();
    state = await createTestApp();
    const { app, config, database } = state;
    const member = await seedAdmin(app, config, 'delegate', 'member');
    const operator = await seedAdmin(app, config, 'operator', 'owner');
    await database.client.exec(`
      insert into organizations(id) values ('north'),('south');
      insert into product_tenants(id,organization_id) values ('owned','north'),('foreign','south');
      insert into organization_memberships(admin_id,organization_id,role) select id,'north','admin' from platform_admins where username='delegate';
    `);
    owner = new AdminAgent(app);
    await owner.signIn(operator);
    const writer = new PostgresUsageLedger(database, {
      flushMs: 10000,
      batchSize: 100,
      queueLimit: 100,
      counterCacheMs: 0,
    });
    try {
      for (const product of ['owned', 'foreign']) {
        const base = path(product);
        for (const id of ['shared', 'other', 'status-target']) {
          expect((await owner.post(base + '/customers', { id })).status).toBe(201);
        }
        const granted = await owner.post(base + '/grants', { ...grant, targetCustomerTenantId: 'other' });
        const issued = await owner.post(base + '/keys', key);
        expect(granted.status).toBe(201);
        expect(issued.status).toBe(201);
        ids.set(product, { grant: granted.body.id as string, key: issued.body.key.keyId as string });
        const tokens = {
          inputTokens: product === 'owned' ? 10 : 86,
          outputTokens: 5,
          totalTokens: product === 'owned' ? 15 : 91,
        };
        writer.record(
          usageRecord({
            productTenantId: product,
            customerTenantId: 'shared',
            ...tokens,
            attempts: [usageAttempt(1, tokens)],
          }),
        );
      }
      await writer.flush();
    } finally {
      await writer.stop();
    }
    delegate = new AdminAgent(app);
    await delegate.signIn(member);
  });
  afterAll(async () => {
    await state.app.close();
    vi.useRealTimers();
  });

  function call(product: string, method: 'get' | 'post' | 'put' | 'delete', suffix: string, body?: object) {
    return state.app.inject({
      method,
      url: path(product) + suffix,
      headers: {
        cookie: delegate.cookie!,
        'x-csrf-token': delegate.csrf!,
        'x-praetor-admin': '1',
        'x-praetor-organization': 'north',
      },
      ...(body && { payload: body }),
    });
  }

  it('setCustomerStatus only changes the owned customer', async () => {
    const change = (product: string) =>
      call(product, 'put', '/customers/status-target/status', { status: 'suspended' });
    expect((await change('foreign')).statusCode).toBe(404);
    expect(await readForeign('/customers')).toMatchObject({
      customers: expect.arrayContaining([expect.objectContaining({ id: 'status-target', status: 'active' })]),
    });
    expect((await change('owned')).json()).toMatchObject({ id: 'status-target', status: 'suspended' });
  });
  it('createGrant leaves foreign grants unchanged', async () => {
    const before = await readForeign('/grants');
    expect((await call('foreign', 'post', '/grants', grant)).statusCode).toBe(404);
    expect(await readForeign('/grants')).toEqual(before);
    expect((await call('owned', 'post', '/grants', grant)).statusCode).toBe(201);
  });
  it('deleteGrant preserves a real foreign grant', async () => {
    const remove = (product: string) => call(product, 'delete', '/grants/' + ids.get(product)!.grant);
    expect((await remove('foreign')).statusCode).toBe(404);
    expect(await readForeign('/grants')).toMatchObject({ grants: [{ id: ids.get('foreign')!.grant }] });
    expect((await remove('owned')).statusCode).toBe(204);
  });
  it('issueKey denies foreign issuance even with fresh MFA', async () => {
    const before = await readForeign('/keys');
    const successes = async () =>
      (
        await state.database.client.query(
          "select count(*)::int as n from admin_audit_events where action='api_key.issued' and outcome='success' and metadata->>'product'='foreign'",
        )
      ).rows;
    expect(await successes()).toEqual([{ n: 1 }]);
    const denied = await call('foreign', 'post', '/keys', key);
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).not.toHaveProperty('plaintext');
    expect(await readForeign('/keys')).toEqual(before);
    expect(await successes()).toEqual([{ n: 1 }]);
    expect((await call('owned', 'post', '/keys', { ...key, name: 'second' })).statusCode).toBe(201);
  });
  it('revokeKey leaves the foreign key active even with fresh MFA', async () => {
    const revoke = (product: string) => call(product, 'post', '/keys/' + ids.get(product)!.key + '/revoke');
    expect((await revoke('foreign')).statusCode).toBe(404);
    expect(await readForeign('/keys')).toMatchObject({ keys: [{ keyId: ids.get('foreign')!.key, status: 'active' }] });
    expect((await revoke('owned')).json()).toEqual({ revoked: true });
  });
  it('productUsage never returns foreign totals', async () => {
    const suffix =
      '/usage?' +
      new URLSearchParams({
        from: new Date(Date.now() - 3600000).toISOString(),
        to: new Date(Date.now() + 3600000).toISOString(),
      }).toString();
    expect(await readForeign(suffix)).toMatchObject({ rows: [{ requests: 1, totalTokens: 91 }] });
    const denied = await call('foreign', 'get', suffix);
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).not.toHaveProperty('rows');
    expect((await call('owned', 'get', suffix)).json()).toMatchObject({ rows: [{ requests: 1, totalTokens: 15 }] });
  });
});
