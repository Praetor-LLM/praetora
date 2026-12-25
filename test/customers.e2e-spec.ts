import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiKeyRepository } from '../src/platform-auth/index.js';
import { PLATFORM_ACTIONS, TenancyRepository, trustedProductScope } from '../src/tenancy/index.js';
import { createTestApp } from './support/create-test-app.js';
import { seedTenancy, type SeededTenancy, limitedKeyHeaders } from './support/tenancy-fixtures.js';

// POST /v1/customers (ADR 0025): a product creates its own customer tenants.
describe('Product-created customers (e2e)', () => {
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  let tenancy: TenancyRepository;
  let noCustomersScopeKey: string;

  const as = (key: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${key}`, ...extra });
  const http = () => request(app.getHttpServer());
  const create = (key: string, body: unknown, extra: Record<string, string> = {}) =>
    http()
      .post('/v1/customers')
      .set(as(key, extra))
      .send(body as object);
  const exists = async (product: string, id: string) =>
    (await tenancy.getCustomerTenant(trustedProductScope(product), id)) !== undefined;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    seeded = await seedTenancy(app);
    tenancy = app.get(TenancyRepository);
    const issued = await app.get(ApiKeyRepository).issue(trustedProductScope('p1'), {
      name: 'no-customers-scope',
      scopes: PLATFORM_ACTIONS.filter((s) => s !== 'customers:manage'),
      expiresAt: null,
      allowedCustomerTenantIds: null,
      allowedResourceTypes: null,
    });
    noCustomersScopeKey = issued.plaintext;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('create', () => {
    it('creates an active customer in the caller product only', async () => {
      const res = await create(seeded.keys.full, { id: 'new-co' }).expect(201);
      expect(res.body).toEqual({ id: 'new-co', parentCustomerTenantId: null, status: 'active' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(await exists('p1', 'new-co')).toBe(true);
      expect(await exists('p2', 'new-co')).toBe(false);
    });

    it('makes the customer usable on the next call: context, BYOK and inference', async () => {
      await create(seeded.keys.full, { id: 'onboarded' }).expect(201);
      const headers = as(seeded.keys.full, { 'x-customer-tenant-id': 'onboarded' });
      const ctx = await http().get('/v1/context').set(headers).expect(200);
      expect(ctx.body).toMatchObject({ productTenantId: 'p1', customerTenantId: 'onboarded' });
      await http()
        .post('/v1/credentials')
        .set(headers)
        .send({ provider: 'openai', apiKey: 'sk-test-fake-onboard-0000' })
        .expect(201);
      const invoke = await http()
        .post('/v1/ai/invoke')
        .set(headers)
        .send({ capability: 'text.generate', input: { messages: [{ role: 'user', content: 'hi' }] } })
        .expect(200);
      expect(invoke.body.output).toMatchObject({ type: 'text' });
    });

    it('accepts a parent customer of the same product', async () => {
      const res = await create(seeded.keys.full, { id: 'new-co-team', parentCustomerTenantId: 'new-co' }).expect(201);
      expect(res.body).toEqual({ id: 'new-co-team', parentCustomerTenantId: 'new-co', status: 'active' });
    });

    it('records the creation in the product audit trail with the key and actor', async () => {
      await create(seeded.keys.full, { id: 'audited-co' }, { 'x-actor-id': 'user-42' }).expect(201);
      const trail = await http().get('/v1/audit-events').set(as(seeded.keys.full)).expect(200);
      const event = (trail.body.events as { action: string; targetId: string }[]).find(
        (e) => e.action === 'customer_tenant.created' && e.targetId === 'audited-co',
      );
      expect(event).toMatchObject({
        targetType: 'customer_tenant',
        outcome: 'success',
        actorId: 'user-42',
        apiKeyId: seeded.keyIds.full,
      });
      // Another product's trail does not show it.
      const other = await http().get('/v1/audit-events').set(as(seeded.keys.otherProduct)).expect(200);
      expect(JSON.stringify(other.body)).not.toContain('audited-co');
    });
  });

  describe('conflicts and validation', () => {
    it('returns 409 customer_exists for an existing ID, including seeded ones', async () => {
      for (const id of ['new-co', 'cust-a', 'cust-suspended']) {
        const res = await create(seeded.keys.full, { id }).expect(409);
        expect(res.body.error.code).toBe('customer_exists');
      }
      // The suspended customer stays suspended.
      expect((await tenancy.getCustomerTenant(trustedProductScope('p1'), 'cust-suspended'))?.status).toBe('suspended');
    });

    it('creates exactly one customer under concurrent requests for the same ID', async () => {
      const results = await Promise.all([1, 2, 3].map(() => create(seeded.keys.full, { id: 'race-co' })));
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      for (const r of results.filter((x) => x.status === 409)) expect(r.body.error.code).toBe('customer_exists');
    });

    it.each([
      ['an invalid ID', { id: 'bad id!' }, 'id'],
      ['an empty ID', { id: '' }, 'id'],
      ['an over-long ID', { id: 'a'.repeat(129) }, 'id'],
      ['a missing ID', {}, 'id'],
      ['an unknown field', { id: 'x-co', productTenantId: 'p2' }, ''],
      ['an invalid parent ID', { id: 'x-co', parentCustomerTenantId: '*' }, 'parentCustomerTenantId'],
    ])('rejects %s with 400', async (_name, body, path) => {
      const res = await create(seeded.keys.full, body).expect(400);
      expect(res.body.error.code).toBe('validation_failed');
      if (path !== '') expect(JSON.stringify(res.body.error.details)).toContain(path);
      expect(await exists('p1', 'x-co')).toBe(false);
    });

    it('rejects a missing parent, the customer as its own parent, and another product parent', async () => {
      for (const [id, parent] of [
        ['orphan-co', 'no-such-parent'],
        ['self-co', 'self-co'],
        ['cross-co', 'cust-x'], // cust-x belongs to p2
      ]) {
        const res = await create(seeded.keys.full, { id, parentCustomerTenantId: parent }).expect(400);
        expect(res.body.error).toMatchObject({
          code: 'validation_failed',
          details: [{ path: 'parentCustomerTenantId', message: expect.any(String) }],
        });
        expect(await exists('p1', id!)).toBe(false);
      }
    });
  });

  describe('authorization', () => {
    it('requires authentication', async () => {
      await create('', { id: 'anon-co' }).expect(401);
      await http().post('/v1/customers').send({ id: 'anon-co' }).expect(401);
      expect(await exists('p1', 'anon-co')).toBe(false);
    });

    it('requires the customers:manage scope', async () => {
      const res = await create(noCustomersScopeKey, { id: 'scopeless-co' }).expect(403);
      expect(res.body.error.code).toBe('insufficient_scope');
      const limited = await http().post('/v1/customers').set(limitedKeyHeaders(seeded)).send({ id: 'scopeless-co' });
      expect(limited.status).toBe(403);
      expect(await exists('p1', 'scopeless-co')).toBe(false);
    });

    it('refuses customer-level and resource-scoped callers, even with the scope', async () => {
      const asCustomer = await create(seeded.keys.full, { id: 'child-of-a' }, { 'x-customer-tenant-id': 'cust-a' });
      expect(asCustomer.status).toBe(403);
      expect(asCustomer.body.error.code).toBe('product_level_required');
      const asResource = await create(
        seeded.keys.full,
        { id: 'child-of-a' },
        { 'x-resource-type': 'collection', 'x-resource-id': 'c1' },
      );
      expect(asResource.status).toBe(403);
      expect(asResource.body.error.code).toBe('product_level_required');
      expect(await exists('p1', 'child-of-a')).toBe(false);
    });

    it('never lets a key limited to some customers create customers', async () => {
      // Without a customer header the key cannot act at product level at all.
      const productLevel = await create(seeded.keys.customerLimited, { id: 'limited-co' }).expect(403);
      expect(productLevel.body.error.code).toBe('tenant_context_denied');
      // With its allowed customer it acts at customer level, which may not create customers.
      const customerLevel = await create(
        seeded.keys.customerLimited,
        { id: 'limited-co' },
        { 'x-customer-tenant-id': 'cust-a' },
      ).expect(403);
      expect(customerLevel.body.error.code).toBe('product_level_required');
      expect(await exists('p1', 'limited-co')).toBe(false);
    });

    it('refuses keys of a suspended product, and revoked or expired keys', async () => {
      await create(seeded.keys.suspendedProduct, { id: 'ghost-co' }).expect(403);
      await create(seeded.keys.revoked, { id: 'ghost-co' }).expect(401);
      await create(seeded.keys.expired, { id: 'ghost-co' }).expect(401);
      expect(await exists('p1', 'ghost-co')).toBe(false);
      expect(await exists('p-suspended', 'ghost-co')).toBe(false);
    });
  });

  describe('cross-product isolation', () => {
    it('keeps the same customer ID in two products as two unrelated tenants', async () => {
      // p1 already has cust-a; p2 may create its own.
      const res = await create(seeded.keys.otherProduct, { id: 'cust-a' }).expect(201);
      expect(res.body.id).toBe('cust-a');
      expect(await exists('p2', 'cust-a')).toBe(true);
      // p1's cust-a is unchanged, and each product's key acts only for its own.
      expect((await tenancy.getCustomerTenant(trustedProductScope('p1'), 'cust-a'))?.parentCustomerTenantId).toBeNull();
      await create(seeded.keys.otherProduct, { id: 'p2-only' }).expect(201);
      const crossed = await http()
        .get('/v1/context')
        .set(as(seeded.keys.full, { 'x-customer-tenant-id': 'p2-only' }))
        .expect(403);
      expect(crossed.body.error.code).toBe('tenant_context_denied');
    });

    it('cannot name a parent from another product', async () => {
      const res = await create(seeded.keys.otherProduct, { id: 'p2-team', parentCustomerTenantId: 'cust-b' }).expect(
        400,
      );
      expect(res.body.error.code).toBe('validation_failed');
      expect(await exists('p2', 'p2-team')).toBe(false);
    });
  });
});
