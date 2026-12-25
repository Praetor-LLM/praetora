import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from '../support/create-test-app.js';
import { seedTenancy, type SeededTenancy } from '../support/tenancy-fixtures.js';

// A key restricted to some customers or resource types is an upper bound on the context it can
// resolve. Leaving a claim header out must not fall back to the broader product-level context,
// where product-level data and product-level grants (here a `*` usage:read grant) apply.
describe('API key allowances (e2e)', () => {
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  const http = () => request(app.getHttpServer());
  const as = (key: string, customer?: string) => ({
    authorization: `Bearer ${key}`,
    ...(customer !== undefined && { 'x-customer-tenant-id': customer }),
  });
  const range = () => ({
    from: new Date(Date.now() - 3_600_000).toISOString(),
    to: new Date(Date.now() + 3_600_000).toISOString(),
  });

  beforeAll(async () => {
    ({ app } = await createTestApp());
    seeded = await seedTenancy(app);
    // One cust-b request so a leak would have something to show.
    await http()
      .post('/v1/credentials')
      .set(as(seeded.keys.full, 'cust-b'))
      .send({ provider: 'openai', apiKey: 'sk-test-fake-allowances-0000' })
      .expect(201);
    await http()
      .post('/v1/ai/invoke')
      .set(as(seeded.keys.full, 'cust-b'))
      .send({ capability: 'text.generate', input: { messages: [{ role: 'user', content: 'hi' }] } })
      .expect(200);
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(['customerLimited', 'limited'] as const)(
    'denies the %s key every product-level read and write when headers are omitted',
    async (name) => {
      const key = seeded.keys[name];
      const denied = async (pending: request.Test) => {
        const res = await pending.expect(403);
        expect((res.body as { error: { code: string } }).error.code).toMatch(
          /^(tenant_context_denied|insufficient_scope)$/,
        );
      };
      await denied(http().get('/v1/context').set(as(key)));
      await denied(
        http()
          .get('/v1/usage/summary')
          .query({ ...range(), customerTenantId: '*' })
          .set(as(key)),
      );
      await denied(
        http()
          .get('/v1/usage/summary')
          .query({ ...range(), customerTenantId: 'cust-b' })
          .set(as(key)),
      );
      await denied(http().put('/v1/billing-policy').set(as(key)).send({ byokPayer: 'platform' }));
      await denied(http().put('/v1/quotas/day').set(as(key)).send({ maxRequests: 5 }));
    },
  );

  it('keeps denying customers outside the allowance', async () => {
    const key = seeded.keys.customerLimited;
    await http().get('/v1/context').set(as(key, 'cust-b')).expect(403);
    await http().get('/v1/usage/summary').query(range()).set(as(key, 'cust-b')).expect(403);
  });

  it('allows customer access without delegating payer assignment', async () => {
    const key = seeded.keys.customerLimited;
    await http().get('/v1/context').set(as(key, 'cust-a')).expect(200);
    await http().put('/v1/billing-policy').set(as(key, 'cust-a')).send({ byokPayer: 'platform' }).expect(403);
    await http().put('/v1/quotas/day').set(as(key, 'cust-a')).send({ maxRequests: 5 }).expect(200);
  });

  it('leaves the product billing policy untouched', async () => {
    const view = await http().get('/v1/billing-policy').set(as(seeded.keys.full)).expect(200);
    expect((view.body as { level: string; policy: unknown }).level).toBe('product');
    expect(JSON.stringify(view.body)).not.toContain('"byokPayer":"platform"');
  });

  it('does not restrict unrestricted keys', async () => {
    await http().get('/v1/context').set(as(seeded.keys.full)).expect(200);
    await http()
      .get('/v1/usage/summary')
      .query({ ...range(), customerTenantId: '*' })
      .set(as(seeded.keys.full))
      .expect(200);
  });
});
