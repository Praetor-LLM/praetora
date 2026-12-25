import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type AppConfig } from '../src/config/index.js';
import { JobWorker } from '../src/jobs/index.js';
import { PLATFORM_ACTIONS } from '../src/tenancy/index.js';
import { AdminAgent, seedAdmin, type SeededAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';
import { settle } from './support/settle.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

// Console users opening product consoles with their session instead of an API key (ADR 0021).
describe('Product consoles for console users (e2e)', () => {
  let app: NestFastifyApplication;
  let config: AppConfig;
  let seeded: SeededTenancy;
  let owner: SeededAdmin;
  let viewer: SeededAdmin;
  let member: SeededAdmin;
  let o: AdminAgent;
  let v: AdminAgent;
  let m: AdminAgent;

  beforeAll(async () => {
    useAdminClock();
    ({ app, config } = await createTestApp({ env: { ADMIN_LOGIN_MAX_PER_IP: '1000' } }));
    seeded = await seedTenancy(app);
    owner = await seedAdmin(app, config, 'owner', 'owner');
    viewer = await seedAdmin(app, config, 'viewer', 'viewer');
    member = await seedAdmin(app, config, 'member-1', 'member');
    o = new AdminAgent(app);
    v = new AdminAgent(app);
    m = new AdminAgent(app);
    await o.signIn(owner);
    await v.signIn(viewer);
    await m.signIn(member);
  });

  afterAll(async () => {
    await app.close();
    vi.useRealTimers();
  });

  it('opens a product console with the session and attributes actions to the user', async () => {
    const ctx = await o.inProduct('p1', 'get', '/v1/context', undefined, { 'x-actor-id': 'someone-else' });
    expect(ctx.status).toBe(200);
    expect(ctx.body).toMatchObject({
      principal: 'console_user',
      apiKeyId: null,
      productTenantId: 'p1',
      actorId: 'user:owner',
    });
    expect(ctx.body.scopes).toHaveLength(PLATFORM_ACTIONS.length);

    const created = await o.inProduct('p1', 'post', '/v1/credentials', {
      provider: 'openai',
      apiKey: 'sk-test-fake-0000',
    });
    expect(created.status).toBe(201);
    const audit = await o.inProduct('p1', 'get', '/v1/audit-events');
    const event = (audit.body.events as { action: string; actorId: string; apiKeyId: string | null }[]).find(
      (e) => e.action === 'credential.created',
    )!;
    expect(event).toMatchObject({ actorId: 'user:owner', apiKeyId: null });
  });

  it('runs web capabilities for console users with ai:invoke, attributed to them', async () => {
    const body = { urls: ['http://127.0.0.1/'] };
    const res = await o.inProduct('p1', 'post', '/v1/web/fetch', body);
    expect(res.status).toBe(200);
    expect(res.body.pages).toMatchObject([{ outcome: 'blocked_url', text: null }]);

    await settle(app);
    const usage = await o.inProduct('p1', 'get', '/v1/usage/requests');
    expect(usage.body.requests[0]).toMatchObject({
      capability: { id: 'web.fetch' },
      actorId: 'user:owner',
      units: { pages: 1, pages_ok: 0 },
    });

    expect((await v.inProduct('p1', 'post', '/v1/web/fetch', body)).body.error.code).toBe('insufficient_scope');
  });

  it('streams playground requests for console users only', async () => {
    // Uses the product credential created in the first test.
    const body = {
      capability: 'text.generate',
      input: { messages: [{ role: 'user', content: 'Say hello in a few words please' }] },
    };
    const res = await o.inProduct('p1', 'post', '/v1/playground/stream', body);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const events = [...res.text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    expect(events[0]).toBe('start');
    expect(events).toContain('delta');
    expect(events.at(-1)).toBe('done');

    // Errors before the stream starts are JSON, as on POST /v1/ai/stream.
    const invalid = await o.inProduct('p1', 'post', '/v1/playground/stream', { capability: 'text.generate' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('ai_validation');

    const withKey = await request(app.getHttpServer())
      .post('/v1/playground/stream')
      .set('authorization', `Bearer ${seeded.keys.full}`)
      .send(body);
    expect(withKey.status).toBe(403);
    expect((await v.inProduct('p1', 'post', '/v1/playground/stream', body)).body.error.code).toBe('insufficient_scope');
  });

  it('requires the client header, the session and the anti-CSRF token', async () => {
    const noHeader = await request(app.getHttpServer())
      .get('/v1/context')
      .set('x-praetor-product', 'p1')
      .set('cookie', o.cookie!);
    expect(noHeader.status).toBe(401);
    const noCookie = await request(app.getHttpServer())
      .get('/v1/context')
      .set('x-praetor-admin', '1')
      .set('x-praetor-product', 'p1');
    expect(noCookie.body.error.code).toBe('admin_unauthenticated');
    const csrf = o.csrf;
    o.csrf = undefined;
    const noCsrf = await o.inProduct('p1', 'post', '/v1/credentials', {
      provider: 'anthropic',
      apiKey: 'sk-test-fake-0001',
    });
    expect(noCsrf.body.error.code).toBe('csrf_failed');
    o.csrf = csrf;
  });

  it('never combines an API key with a console session', async () => {
    // An Authorization header always takes the API-key path: p2's key, not the owner's p1 access.
    const res = await o.inProduct('p1', 'get', '/v1/context', undefined, {
      authorization: `Bearer ${seeded.keys.otherProduct}`,
    });
    expect(res.body).toMatchObject({ principal: 'product_api_key', productTenantId: 'p2' });
  });

  it('gives read-only roles read scopes only', async () => {
    expect((await v.inProduct('p1', 'get', '/v1/credentials')).status).toBe(200);
    const write = await v.inProduct('p1', 'post', '/v1/credentials', {
      provider: 'google',
      apiKey: 'sk-test-fake-0002',
    });
    expect(write.body.error.code).toBe('insufficient_scope');
  });

  it('adds a restricted action only for the granted customer', async () => {
    await o.stepUp(owner);
    expect(
      (
        await o.send('put', '/v1/admin/admins/' + viewer.id + '/product-access/p1', {
          scopes: ['ai:invoke'],
          allowedCustomerTenantIds: ['cust-a'],
        })
      ).status,
    ).toBe(200);
    for (const id of ['cust-a', 'cust-b', null]) {
      const result = await v.inProduct('p1', 'get', '/v1/context', undefined, id ? { 'x-customer-tenant-id': id } : {});
      expect(result.body.scopes).toContain('documents:read');
      expect((result.body.scopes as string[]).includes('ai:invoke')).toBe(id === 'cust-a');
    }
  });

  it('lets members open only the products, scopes and customers they were given', async () => {
    expect((await m.inProduct('p1', 'get', '/v1/context')).body.error.code).toBe('product_access_denied');
    expect((await m.get('/v1/admin/auth/products')).body.products).toEqual([]);

    await o.stepUp(owner);
    const grant = await o.send('put', `/v1/admin/admins/${member.id}/product-access/p1`, {
      scopes: ['ai:invoke', 'documents:read', 'documents:write', 'jobs:read'],
      allowedCustomerTenantIds: ['cust-a'],
    });
    expect(grant.status).toBe(200);
    expect(grant.body.grants).toHaveLength(1);

    const ctx = await m.inProduct('p1', 'get', '/v1/context', undefined, { 'x-customer-tenant-id': 'cust-a' });
    expect(ctx.status).toBe(200);
    expect(ctx.body.scopes).toEqual(['ai:invoke', 'documents:read', 'documents:write', 'jobs:read']);
    expect((await m.inProduct('p1', 'get', '/v1/context')).body.error.code).toBe('tenant_context_denied');
    expect(
      (await m.inProduct('p1', 'get', '/v1/context', undefined, { 'x-customer-tenant-id': 'cust-b' })).body.error.code,
    ).toBe('tenant_context_denied');
    expect((await m.inProduct('p2', 'get', '/v1/context')).body.error.code).toBe('product_access_denied');
    expect(
      (await m.inProduct('p1', 'get', '/v1/credentials', undefined, { 'x-customer-tenant-id': 'cust-a' })).body.error
        .code,
    ).toBe('insufficient_scope');
    const mine = await m.get('/v1/admin/auth/products');
    expect(mine.body.products).toEqual([
      expect.objectContaining({ productTenantId: 'p1', access: expect.objectContaining({ source: 'grant' }) }),
    ]);
  });

  it('runs background jobs as the user and stops them when access is revoked', async () => {
    const worker = app.get(JobWorker);
    const headers = { 'x-customer-tenant-id': 'cust-a' };
    // Embeddings need a provider credential for the customer (the fake gateway accepts any key).
    expect(
      (await o.inProduct('p1', 'post', '/v1/credentials', { provider: 'openai', apiKey: 'sk-test-fake-0003' }, headers))
        .status,
    ).toBe(201);
    const ingest = (id: string) =>
      m.inProduct(
        'p1',
        'post',
        '/v1/retrieval/documents',
        { documentId: id, version: '1', content: { type: 'text', text: 'Hello console.' } },
        headers,
      );
    expect((await ingest('doc-1')).status).toBe(202);
    while (await worker.runOnce()) {
      /* drain */
    }
    expect((await m.inProduct('p1', 'get', '/v1/retrieval/documents/doc-1', undefined, headers)).body.status).toBe(
      'ready',
    );

    expect((await ingest('doc-2')).status).toBe(202);
    await o.stepUp(owner);
    expect((await o.send('delete', `/v1/admin/admins/${member.id}/product-access/p1`)).status).toBe(200);
    while (await worker.runOnce()) {
      /* drain */
    }
    expect((await m.inProduct('p1', 'get', '/v1/context', undefined, headers)).body.error.code).toBe(
      'product_access_denied',
    );
    const job = await o.inProduct('p1', 'get', '/v1/jobs', undefined, headers);
    const second = (job.body.jobs as { status: string; errorCode: string | null }[])[0]!;
    expect(second.status).toBe('failed');
  });

  it('stops anyone from granting more product access than they hold', async () => {
    const manager = await seedAdmin(app, config, 'access-manager', 'custom', [
      'admins:read',
      'admins:manage',
      'consoles:read',
    ]);
    const mg = new AdminAgent(app);
    await mg.signIn(manager);
    await mg.stepUp(manager);
    const target = await seedAdmin(app, config, 'member-2', 'member');
    const tooMuch = await mg.send('put', `/v1/admin/admins/${target.id}/product-access/p1`, {
      scopes: ['credentials:manage'],
    });
    expect(tooMuch.body.error.code).toBe('admin_forbidden');
    const ok = await mg.send('put', `/v1/admin/admins/${target.id}/product-access/p1`, { scopes: ['usage:read'] });
    expect(ok.status).toBe(200);
    expect(
      (await mg.send('put', `/v1/admin/admins/${target.id}/product-access/missing`, { scopes: ['usage:read'] })).status,
    ).toBe(404);
  });
});
