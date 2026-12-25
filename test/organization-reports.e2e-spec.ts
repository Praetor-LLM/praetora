import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AdminAgent, seedAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';

describe('organization accounting', () => {
  let state: Awaited<ReturnType<typeof createTestApp>>;
  let agent: AdminAgent;
  const day = 'from=2026-03-08&to=2026-03-08&timeZone=America/New_York';
  const get = (path: string, org = 'north') =>
    state.app.inject({
      url: '/v1/admin/reports/' + path,
      headers: { cookie: agent.cookie!, 'x-praetor-admin': '1', ...(org && { 'x-praetor-organization': org }) },
    });
  beforeAll(async () => {
    useAdminClock();
    state = await createTestApp();
    const { database, app, config } = state;
    const member = await seedAdmin(app, config, 'delegate', 'member');
    await database.client.exec(`
    insert into organizations(id,monthly_budget_usd) values('north',1500),('south',700);
    insert into product_tenants(id,organization_id,alias) values('p1','north','same'),('p2','north','other'),('p3','south','same');
    insert into organization_memberships(admin_id,organization_id,role) select id,'north','admin' from platform_admins;
    insert into ai_requests(id, product_tenant_id,customer_tenant_id,correlation_id,request_hash,capability,
    capability_version,environment,billing_period,status,provider,model_id,payer,credential_mode,attempt_count,
    cost_micros,cost_currency,cost_source,started_at,completed_at)
    select gen_random_uuid(),product,'shared','corr','hash','text.generate',1,'test','2026-03',status,'test','tiny',
      payer,'customer_byok',tries,cost,case when cost is not null then 'USD' end,source,at_time::timestamptz,at_time::timestamptz
    from (values
      ('p1','succeeded','provider_direct',2,250000000,'provider_reported','2026-03-08 05:00Z'),
      ('p2','succeeded','product_tenant',1,750000000,'platform_estimate','2026-03-08 05:00Z'),
      ('p1','failed','provider_direct',0,null,null,'2026-03-09 03:59Z'),
      ('p3','succeeded','platform',1,900000000,'provider_reported','2026-03-08 05:00Z'),
      ('p2','succeeded','platform',1,1000000,'provider_reported','2026-03-08 04:59Z'),
      ('p2','succeeded','platform',1,2000000,'provider_reported','2026-03-09 04:00Z')
    ) t(product,status,payer,tries,cost,source,at_time);
    insert into ai_attempts(request_id,product_tenant_id,customer_tenant_id,attempt_number,model_id,provider,
      credential_id,outcome,duration_ms,usage_source,input_tokens,output_tokens,started_at)
    select id, product_tenant_id,customer_tenant_id,n,model_id,provider,'private-credential','ok',20,
      'provider_reported',10,5,started_at from ai_requests cross join lateral generate_series(1,attempt_count) n;
    insert into audit_events(product_tenant_id,action,target_type,outcome,correlation_id,occurred_at)
    values ('p1','key.revoked','key','success','one','2026-03-08 05:00Z'),
      ('p3','foreign.activity','key','success','two','2026-03-08 05:00Z');
    insert into admin_audit_events(action,target_type,outcome,correlation_id,metadata,occurred_at)
    values ('organization.invite','member','success','one','{"organization_id":"north","notes":"sensitive"}','2026-03-08 05:00Z'),
      ('foreign.invite','member','success','two','{"organization_id":"south"}','2026-03-08 05:00Z');
  `);
    agent = new AdminAgent(app);
    await agent.signIn(member);
  });
  afterAll(async () => {
    await state.app.close();
    vi.useRealTimers();
  });
  it('separates logical requests, retry tokens, estimated and unknown costs across a DST boundary', async () => {
    const res = await get('overview?' + day + '&groupBy=payer');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      totals: [
        {
          currency: 'USD',
          requests: 2,
          inputTokens: 30,
          outputTokens: 15,
          attempts: 3,
          costMicros: 1000000000,
          estimated: 1,
        },
        { currency: null, requests: 1, failures: 1, unpriced: 1, costMicros: null },
      ],
      previous: [{ requests: 1, costMicros: 1000000 }],
      monthlyBudgetUsd: 1500,
      forecastUsd: null,
    });
    expect(res.json<{ groups: unknown[] }>().groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ group: 'product_tenant', costMicros: 750000000 }),
        expect.objectContaining({ group: 'provider_direct', costMicros: 250000000 }),
      ]),
    );
  });
  it('keeps same-named customers separate and limits filters to owned products', async () => {
    const first = await get('breakdown?' + day + '&groupBy=customer&limit=1');
    const { groups, nextCursor } = first.json<{ groups: { productId: string }[]; nextCursor: string }>();
    expect(groups).toHaveLength(1);
    expect(nextCursor).toBeTruthy();
    const second = await get('breakdown?' + day + '&groupBy=customer&cursor=' + nextCursor);
    expect(second.json()).toMatchObject({ groups: [{ group: 'shared' }, { group: 'shared' }], nextCursor: null });
    expect((await get('usage?' + day + '&productId=p3')).json()).toMatchObject({ totals: [], groups: [] });
    expect((await get('cost?' + day + '&customerId=shared')).statusCode).toBe(400);
    expect((await get('overview?timeZone=Unknown/Zone')).statusCode).toBe(400);
  });
  it('exports only authorized rows and paginates ties without losing or duplicating an event', async () => {
    for (const path of ['export', 'audit']) {
      const ids = new Set<string>();
      let cursor: string | null = null;
      do {
        const res = await get(path + '?' + day + '&limit=1' + (cursor ? '&cursor=' + cursor : ''));
        expect(res.statusCode, res.body).toBe(200);
        expect(res.body).not.toMatch(/foreign|sensitive|private-credential|"p3"/);
        const data: { events: { eventId: string }[]; nextCursor: string | null } = res.json();
        expect(data.events).toHaveLength(1);
        const id = data.events[0]!.eventId;
        expect(ids.has(id)).toBe(false);
        ids.add(id);
        cursor = data.nextCursor;
      } while (cursor);
      expect(ids.size).toBe(path === 'export' ? 3 : 2);
    }
    const own = await get('export?' + day + '&productId=p2&customerId=shared');
    expect(own.json()).toMatchObject({
      version: 1,
      organizationId: 'north',
      events: [{ productId: 'p2', credentialMode: 'customer_byok', payer: 'product_tenant', costMicros: '750000000' }],
    });
  });
  it('denies absent, forged and revoked memberships even with a direct product grant', async () => {
    expect((await get('export', '')).statusCode).toBe(403);
    expect((await get('audit', 'south')).statusCode).toBe(403);
    await state.database.client.exec(`
 insert into admin_product_access(admin_id,product_tenant_id,scopes) select id,'p1',array['usage:read'] from platform_admins;
 delete from organization_memberships where organization_id='north';`);
    expect((await get('export')).statusCode).toBe(403);
  });
});
