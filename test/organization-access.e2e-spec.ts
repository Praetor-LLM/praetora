import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AdminAgent, seedAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';

describe('organization administration', () => {
  let state: Awaited<ReturnType<typeof createTestApp>>;
  let agent: AdminAgent;
  beforeAll(async () => {
    useAdminClock();
    state = await createTestApp();
    const user = await seedAdmin(state.app, state.config, 'delegate', 'member');
    await state.database.client.exec(`
    insert into organizations(id) values ('north'),('south');
    insert into product_tenants(id, organization_id) values ('private','south'),('legacy','default'),('existing','north');
    insert into organization_memberships(admin_id,organization_id,role) select id,'north','admin' from platform_admins;
    insert into organization_memberships(admin_id,organization_id,role) select id,'default','viewer' from platform_admins;`);
    agent = new AdminAgent(state.app);
    await agent.signIn(user);
  });
  afterAll(async () => {
    await state.app.close();
    vi.useRealTimers();
  });
  function call(method: 'get' | 'post' | 'put' | 'delete', path: string, org = 'north', body?: object) {
    return state.app.inject({
      method,
      url: '/v1/admin/' + path,
      headers: {
        cookie: agent.cookie!,
        'x-praetor-admin': '1',
        'x-csrf-token': agent.csrf!,
        'x-praetor-organization': org,
      },
      ...(body && { payload: body }),
    });
  }
  it('binds product creation to the selected membership', async () => {
    expect((await agent.get('/v1/admin/auth/memberships')).body.memberships).toHaveLength(2);
    const created = await call('post', 'products', 'north', { id: 'Mine' });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect((await call('post', 'products', 'north', { id: 'mine' })).statusCode).toBe(409);
    expect((await call('get', 'products/' + id)).json()).toMatchObject({ id, alias: 'mine' });
    expect((await call('get', 'products')).json()).toEqual({
      products: expect.arrayContaining([
        expect.objectContaining({ id: 'existing' }),
        expect.objectContaining({ id, alias: 'mine' }),
      ]),
    });
    expect((await call('get', 'products/legacy', 'default')).statusCode).toBe(200);
    expect((await call('post', 'products', 'default', { id: 'blocked' })).statusCode).toBe(403);
  });
  it('denies global privileges, forged selectors and foreign products', async () => {
    expect((await agent.get('/v1/admin/products')).status).toBe(403);
    expect((await call('get', 'products', 'south')).statusCode).toBe(403);
    for (const path of ['admins', 'platform/overview', 'platform/audit-events']) {
      expect((await call('get', path)).statusCode).toBe(403);
    }
    for (const path of ['', '/customers', '/keys', '/grants', '/audit-events']) {
      expect((await call('get', 'products/private' + path)).statusCode).toBe(404);
    }
    expect((await call('put', 'products/private/status', 'north', { status: 'suspended' })).statusCode).toBe(404);
    expect((await call('post', 'products/private/customers', 'north', { id: 'oops' })).statusCode).toBe(404);
    expect((await state.database.client.query("select status from product_tenants where id='private'")).rows).toEqual([
      { status: 'active' },
    ]);
  });
  it('checks console ownership and revocation on a live session', async () => {
    expect((await agent.inProduct('existing', 'get', '/v1/context')).status).toBe(200);
    expect(
      (await agent.inProduct('existing', 'get', '/v1/context', undefined, { 'x-praetor-organization': 'default' }))
        .status,
    ).toBe(403);
    expect((await agent.inProduct('private', 'get', '/v1/context')).status).toBe(403);
    await state.database.client.exec("delete from organization_memberships where organization_id='north'");
    expect((await call('get', 'products')).statusCode).toBe(403);
    expect((await agent.inProduct('existing', 'get', '/v1/context')).status).toBe(403);
    expect((await agent.get('/v1/admin/auth/products')).body.products).toEqual([
      expect.objectContaining({ productTenantId: 'legacy' }),
    ]);
  });
});
