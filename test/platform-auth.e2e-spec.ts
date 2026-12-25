import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Ctx, type RequestContext, RequireScopes } from '../src/platform-auth/index.js';
import { AuthorizationService, type OwnerScope, TenancyModule } from '../src/tenancy/index.js';
import { createTestApp } from './support/create-test-app.js';
import { limitedKeyHeaders, seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

// Platform-owned records with known owners, to exercise record-level authorization over HTTP.
const RECORDS: Record<string, OwnerScope> = {
  'r-a': { productTenantId: 'p1', customerTenantId: 'cust-a', resourceScope: null },
  'r-a-c1': { productTenantId: 'p1', customerTenantId: 'cust-a', resourceScope: { type: 'collection', id: 'c1' } },
  'r-a-c2': { productTenantId: 'p1', customerTenantId: 'cust-a', resourceScope: { type: 'collection', id: 'c2' } },
  'r-a-child': { productTenantId: 'p1', customerTenantId: 'cust-a-child', resourceScope: null },
  'r-b': { productTenantId: 'p1', customerTenantId: 'cust-b', resourceScope: null },
  'r-x': { productTenantId: 'p2', customerTenantId: 'cust-x', resourceScope: null },
  'r-p1': { productTenantId: 'p1', customerTenantId: null, resourceScope: null },
};

@Controller('test-tenancy')
class TenancyProbeController {
  constructor(private readonly authz: AuthorizationService) {}

  @Get('documents/:id')
  @RequireScopes('documents:read')
  async document(@Ctx() ctx: RequestContext, @Param('id') id: string): Promise<{ id: string }> {
    const owner = RECORDS[id];
    if (owner === undefined) throw new NotFoundException({ code: 'not_found', message: 'Resource not found' });
    await this.authz.authorizeOrThrow(ctx, 'documents:read', owner);
    return { id };
  }

  @Get('usage/:id')
  @RequireScopes('usage:read')
  async usage(@Ctx() ctx: RequestContext, @Param('id') id: string): Promise<{ id: string }> {
    const owner = RECORDS[id];
    if (owner === undefined) throw new NotFoundException({ code: 'not_found', message: 'Resource not found' });
    await this.authz.authorizeOrThrow(ctx, 'usage:read', owner);
    return { id };
  }

  @Get('jobs-admin')
  @RequireScopes('jobs:manage')
  jobsAdmin(): { ok: true } {
    return { ok: true };
  }
}

describe('Platform authentication and tenant context (e2e)', () => {
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
  const get = (path: string, headers: Record<string, string> = {}) =>
    request(app.getHttpServer()).get(path).set(headers);

  beforeAll(async () => {
    const created = await createTestApp({ extra: { imports: [TenancyModule], controllers: [TenancyProbeController] } });
    app = created.app;
    seeded = await seedTenancy(app);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('authentication (rejected before any tenant data access)', () => {
    const unauthenticated = { error: { code: 'unauthenticated', message: 'Missing or invalid platform credential' } };

    it.each<[string, () => Record<string, string>]>([
      ['no Authorization header', () => ({})],
      ['a non-Bearer scheme', () => ({ authorization: `Basic ${seeded.keys.full}` })],
      ['a malformed key', () => bearer('prt_local_not-a-key')],
      ['a key for another environment', () => bearer(seeded.keys.wrongEnvironment)],
      ['an unknown key ID', () => bearer(seeded.keys.full.replace(seeded.keyIds.full, 'f'.repeat(24)))],
      ['a wrong secret', () => bearer(`${seeded.keys.full.slice(0, -4)}0000`)],
      ['a revoked key', () => bearer(seeded.keys.revoked)],
      ['an expired key', () => bearer(seeded.keys.expired)],
    ])('returns 401 for %s', async (_label, headers) => {
      const res = await get('/v1/context', headers()).expect(401);
      expect(res.body).toMatchObject(unauthenticated);
    });

    it('does not echo the presented key', async () => {
      const res = await get('/v1/context', bearer(seeded.keys.revoked)).expect(401);
      expect(JSON.stringify(res.body)).not.toContain(seeded.keys.revoked);
    });

    it('keeps health probes public', async () => {
      await get('/health/live').expect(200);
      await get('/health/ready').expect(200);
    });

    it('rejects a key whose product tenant is suspended', async () => {
      const res = await get('/v1/context', bearer(seeded.keys.suspendedProduct)).expect(403);
      expect(res.body.error.code).toBe('tenant_context_denied');
    });
  });

  describe('trusted context resolution', () => {
    it('resolves the product tenant from the key, ignoring any claimed product', async () => {
      const res = await get('/v1/context', { ...bearer(seeded.keys.full), 'x-product-tenant-id': 'p2' }).expect(200);
      expect(res.body).toEqual({
        apiKeyId: seeded.keyIds.full,
        principal: 'product_api_key',
        productTenantId: 'p1',
        customerTenantId: null,
        resourceScope: null,
        actorId: null,
        scopes: expect.arrayContaining(['ai:invoke', 'documents:read']),
        environment: 'local',
      });
    });

    it('accepts valid customer, resource and actor claims', async () => {
      const res = await get('/v1/context', {
        ...bearer(seeded.keys.full),
        'x-customer-tenant-id': 'cust-a',
        'x-resource-type': 'collection',
        'x-resource-id': 'c1',
        'x-actor-id': 'user-123',
      }).expect(200);
      expect(res.body).toMatchObject({
        customerTenantId: 'cust-a',
        resourceScope: { type: 'collection', id: 'c1' },
        actorId: 'user-123',
      });
    });

    it.each<[string, Record<string, string>]>([
      ["another product's customer (spoofed)", { 'x-customer-tenant-id': 'cust-x' }],
      ['a non-existent customer', { 'x-customer-tenant-id': 'cust-nope' }],
      ['a suspended customer', { 'x-customer-tenant-id': 'cust-suspended' }],
    ])('returns 403 for %s with one generic message', async (_label, headers) => {
      const res = await get('/v1/context', { ...bearer(seeded.keys.full), ...headers }).expect(403);
      expect(res.body.error).toMatchObject({
        code: 'tenant_context_denied',
        message: 'Tenant context not permitted for this credential',
      });
    });

    it('enforces per-key customer and resource-type allowances', async () => {
      await get('/v1/context', limitedKeyHeaders(seeded)).expect(200);
      await get('/v1/context', { ...limitedKeyHeaders(seeded), 'x-customer-tenant-id': 'cust-b' }).expect(403);
      await get('/v1/context', {
        ...bearer(seeded.keys.limited),
        'x-customer-tenant-id': 'cust-a',
        'x-resource-type': 'folder',
        'x-resource-id': 'f1',
      }).expect(403);
    });

    // A restricted key's allowances bound the context it can resolve: leaving a claim header out
    // must not fall back to the broader product-level or customer-level context.
    it('rejects a restricted key that omits the claims its allowances cover', async () => {
      const denied = (headers: Record<string, string>) => get('/v1/context', headers).expect(403);
      await denied(bearer(seeded.keys.limited));
      await denied({ ...bearer(seeded.keys.limited), 'x-customer-tenant-id': 'cust-a' });
      await denied({ ...bearer(seeded.keys.customerLimited) });
      await get('/v1/context', { ...bearer(seeded.keys.customerLimited), 'x-customer-tenant-id': 'cust-a' }).expect(
        200,
      );
      // Unrestricted keys still may act at product level.
      await get('/v1/context', bearer(seeded.keys.full)).expect(200);
    });

    it.each<[string, Record<string, string>]>([
      ['a malformed customer ID', { 'x-customer-tenant-id': 'bad id with spaces' }],
      ['a resource type without an ID', { 'x-resource-type': 'collection' }],
      ['a resource ID without a type', { 'x-resource-id': 'orphan-resource' }],
      ['a malformed actor ID', { 'x-actor-id': 'x'.repeat(200) }],
    ])('returns 400 for %s, naming the header but not the value', async (_label, headers) => {
      const res = await get('/v1/context', { ...bearer(seeded.keys.full), ...headers }).expect(400);
      expect(res.body.error.code).toBe('validation_failed');
      expect(res.body.error.details[0].path).toMatch(/^x-/);
      for (const value of Object.values(headers)) expect(JSON.stringify(res.body)).not.toContain(value);
    });
  });

  describe('route scopes', () => {
    it('returns 403 insufficient_scope when the key lacks the route scope', async () => {
      const res = await get('/v1/test-tenancy/jobs-admin', limitedKeyHeaders(seeded)).expect(403);
      expect(res.body.error.code).toBe('insufficient_scope');
    });

    it('allows the route when the key holds the scope', async () => {
      await get('/v1/test-tenancy/jobs-admin', bearer(seeded.keys.full)).expect(200);
    });
  });

  describe('record-level isolation', () => {
    const asCustomer = (customer: string, extra: Record<string, string> = {}) => ({
      ...bearer(seeded.keys.full),
      'x-customer-tenant-id': customer,
      ...extra,
    });
    const inCollection = (id: string) => ({ 'x-resource-type': 'collection', 'x-resource-id': id });

    it('allows own customer records', async () => {
      await get('/v1/test-tenancy/documents/r-a', asCustomer('cust-a')).expect(200, { id: 'r-a' });
    });

    it('hides cross-product records as 404', async () => {
      const res = await get('/v1/test-tenancy/documents/r-x', asCustomer('cust-a')).expect(404);
      expect(res.body.error.code).toBe('not_found');
      await get('/v1/test-tenancy/documents/r-a', bearer(seeded.keys.otherProduct)).expect(404);
    });

    it('hides sibling customer records as 404', async () => {
      await get('/v1/test-tenancy/documents/r-b', asCustomer('cust-a')).expect(404);
    });

    it('denies parent → child and child → parent without a grant', async () => {
      await get('/v1/test-tenancy/documents/r-a-child', asCustomer('cust-a')).expect(404);
      await get('/v1/test-tenancy/documents/r-a', asCustomer('cust-a-child')).expect(404);
    });

    it('denies product-level callers customer records without a grant', async () => {
      await get('/v1/test-tenancy/documents/r-a', bearer(seeded.keys.full)).expect(404);
      await get('/v1/test-tenancy/documents/r-p1', bearer(seeded.keys.full)).expect(200);
    });

    it('isolates resource scopes', async () => {
      await get('/v1/test-tenancy/documents/r-a-c1', asCustomer('cust-a', inCollection('c1'))).expect(200);
      await get('/v1/test-tenancy/documents/r-a-c2', asCustomer('cust-a', inCollection('c1'))).expect(404);
      await get('/v1/test-tenancy/documents/r-a', asCustomer('cust-a', inCollection('c1'))).expect(404);
      await get('/v1/test-tenancy/documents/r-a-c1', asCustomer('cust-a')).expect(404);
    });

    it("applies an explicit product-level '*' grant only to its action", async () => {
      await get('/v1/test-tenancy/usage/r-a-c1', bearer(seeded.keys.full)).expect(200);
      await get('/v1/test-tenancy/usage/r-b', bearer(seeded.keys.full)).expect(200);
      await get('/v1/test-tenancy/usage/r-x', bearer(seeded.keys.full)).expect(404);
      await get('/v1/test-tenancy/documents/r-b', bearer(seeded.keys.full)).expect(404);
    });
  });
});
