import { it, expect, vi } from 'vitest';
import { AdminAgent, seedAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';
import { seedTenancy } from './support/tenancy-fixtures.js';

it('shares customer capacity between product and admin APIs and checks installation product creation', async () => {
  useAdminClock();
  let max = 5;
  const products = vi.fn(() => Promise.resolve(3));
  const customers = vi.fn(() => (max < 0 ? new Promise<number>(() => {}) : Promise.resolve(max)));
  const { app, database, config } = await createTestApp({
    extensions: {
      timeoutMs: 1000,
      entitlements: {
        allows: () => Promise.resolve(true),
        productLimit: products,
        customerLimit: customers,
      },
    },
  });
  try {
    const { keys } = await seedTenancy(app);
    const agent = new AdminAgent(app);
    await agent.signIn(await seedAdmin(app, config, 'ops', 'owner'));
    const url = '/v1/admin/products';
    expect((await agent.post(url, { id: 'denied' })).status).toBe(429);
    expect(products).toHaveBeenCalledWith('default', expect.any(AbortSignal));
    const create = (id: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/customers',
        headers: { authorization: 'Bearer ' + keys.full },
        payload: { id },
      });
    const [a, b] = await Promise.all([create('first'), agent.post(url + '/p1/customers', { id: 'second' })]);
    expect([a.statusCode, b.status].sort()).toEqual([201, 429]);
    expect(customers).toHaveBeenCalledWith('default', expect.any(AbortSignal));
    expect((await agent.post(url + '/p2/customers', { id: 'independent' })).status).toBe(201);
    max = 2;
    expect((await create('over')).statusCode).toBe(429);
    max = 6;
    expect((await create('over')).statusCode).toBe(201);
    max = -1;
    const timeout = await create('pending');
    expect(timeout.statusCode).toBe(503);
    expect(timeout.json()).toMatchObject({ error: { code: 'extension_unavailable', retryable: true } });
    max = NaN;
    expect((await agent.post(url + '/p1/customers', { id: 'pending' })).status).toBe(503);
    expect(
      (await database.client.query("select id from customer_tenants where product_tenant_id='p1'")).rows,
    ).toHaveLength(6);
    // A downgrade arriving while the host is calculating capacity invalidates
    // the result of that provider call before either kind of resource is added.
    const staleLimit = async () => {
      await database.client.exec("update organizations set daily_requests=1 where id='default'");
      return 100;
    };
    products.mockImplementationOnce(staleLimit);
    customers.mockImplementationOnce(staleLimit);
    expect((await agent.post(url, { id: 'stale' })).body.error.code).toBe('stale_policy');
    expect((await create('stale')).json()).toMatchObject({ error: { code: 'stale_policy' } });
    const results = await database.client.query(
      "select metadata->>'reason' as reason from admin_audit_events where metadata->>'organization_id'='default' and metadata->>'policy_revision'='1'",
    );
    expect(results.rows).toEqual(
      expect.arrayContaining(
        ['allocated', 'timeout', 'unavailable', 'customer_limit', 'product_limit'].map((reason) => ({ reason })),
      ),
    );
  } finally {
    await app.close();
    vi.useRealTimers();
  }
}, 30000);
