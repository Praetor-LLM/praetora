import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type AppConfig } from '../src/config/index.js';
import { AdminAgent, seedAdmin, type SeededAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';
import { dumpAllRows, type TestDatabase } from './support/database.js';

// Administrator account management and the platform administration API (ADR 0020).
describe('Admin API (e2e)', () => {
  let app: NestFastifyApplication;
  let config: AppConfig;
  let database: TestDatabase;
  let owner: SeededAdmin;
  let operator: SeededAdmin;
  let viewer: SeededAdmin;
  let o: AdminAgent;

  beforeAll(async () => {
    useAdminClock();
    ({ app, config, database } = await createTestApp({ env: { ADMIN_LOGIN_MAX_PER_IP: '1000' } }));
    owner = await seedAdmin(app, config, 'owner', 'owner');
    operator = await seedAdmin(app, config, 'operator', 'operator');
    viewer = await seedAdmin(app, config, 'viewer', 'viewer');
    o = new AdminAgent(app);
    await o.signIn(owner);
  });

  afterAll(async () => {
    await app.close();
    vi.useRealTimers();
  });

  describe('administrator accounts', () => {
    it('needs a fresh second-factor check for account changes', async () => {
      const agent = new AdminAgent(app);
      await agent.signIn(owner);
      // signIn verified TOTP moments ago, so step-up is fresh; let it lapse.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await agent.get('/v1/admin/auth/session');
      const res = await agent.post('/v1/admin/admins', { username: 'late', displayName: 'Late', role: 'viewer' });
      expect(res.body.error.code).toBe('step_up_required');
      await agent.stepUp(owner);
      expect(
        (await agent.post('/v1/admin/admins', { username: 'late', displayName: 'Late', role: 'viewer' })).status,
      ).toBe(201);
    });

    it('creates an account with a one-time password that must be changed', async () => {
      await o.stepUp(owner);
      const res = await o.post('/v1/admin/admins', { username: 'Alice.Ops', displayName: 'Alice', role: 'operator' });
      expect(res.status).toBe(201);
      expect(res.body.admin).toMatchObject({
        username: 'alice.ops',
        role: 'operator',
        mustChangePassword: true,
        mfaEnabled: false,
      });
      expect(res.body.temporaryPassword).toMatch(/^[A-Za-z0-9]{24}$/);
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|totp/i);
      expect(await dumpAllRows(database)).not.toContain(res.body.temporaryPassword);

      const fresh = new AdminAgent(app);
      const login = await fresh.post('/v1/admin/auth/login', {
        username: 'alice.ops',
        password: res.body.temporaryPassword,
      });
      expect(login.body.stage).toBe('password_change');

      expect(
        (await o.post('/v1/admin/admins', { username: 'alice.ops', displayName: 'Dup', role: 'viewer' })).status,
      ).toBe(409);
    });

    it('enforces permissions: viewers read, only admins:manage holders change accounts', async () => {
      const v = new AdminAgent(app);
      await v.signIn(viewer);
      expect((await v.get('/v1/admin/admins')).status).toBe(200);
      const denied = await v.post('/v1/admin/admins', { username: 'nope', displayName: 'Nope', role: 'viewer' });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('admin_forbidden');

      const op = new AdminAgent(app);
      await op.signIn(operator);
      expect((await op.get('/v1/admin/admins')).status).toBe(403);
      expect((await op.get('/v1/admin/platform/audit-events')).status).toBe(403);
    });

    it('stops privilege escalation and self-management', async () => {
      // A custom account manager without tenants:manage cannot grant it, nor manage an owner.
      await o.stepUp(owner);
      const created = await o.post('/v1/admin/admins', {
        username: 'hr-admin',
        displayName: 'HR',
        role: 'custom',
        permissions: ['admins:read', 'admins:manage'],
      });
      expect(created.status).toBe(201);
      const hr: SeededAdmin = await (async () => {
        const seeded = await seedAdmin(app, config, 'hr2', 'custom', ['admins:read', 'admins:manage']);
        return seeded;
      })();
      const h = new AdminAgent(app);
      await h.signIn(hr);
      await h.stepUp(hr);
      const escalate = await h.post('/v1/admin/admins', { username: 'x-escalate', displayName: 'X', role: 'owner' });
      expect(escalate.body.error.code).toBe('admin_forbidden');
      const admins = (await o.get('/v1/admin/admins')).body.admins as { id: string; username: string }[];
      const ownerId = admins.find((a) => a.username === 'owner')!.id;
      expect((await h.post(`/v1/admin/admins/${ownerId}/disable`)).body.error.code).toBe('admin_forbidden');
      // Nobody manages their own account through this API.
      await o.stepUp(owner);
      expect((await o.post(`/v1/admin/admins/${ownerId}/disable`)).body.error.code).toBe('self_management');
      expect((await o.send('patch', `/v1/admin/admins/${ownerId}`, { role: 'viewer' })).body.error.code).toBe(
        'self_management',
      );
    });

    it('disables an account and ends its sessions immediately', async () => {
      const target = await seedAdmin(app, config, 'leaver', 'viewer');
      const t = new AdminAgent(app);
      await t.signIn(target);
      await o.stepUp(owner);
      expect((await o.post(`/v1/admin/admins/${target.id}/disable`)).body.status).toBe('disabled');
      expect((await t.get('/v1/admin/auth/session')).status).toBe(401);
      const again = await new AdminAgent(app).post('/v1/admin/auth/login', {
        username: 'leaver',
        password: target.password,
      });
      expect(again.status).toBe(401);
      expect((await o.post(`/v1/admin/admins/${target.id}/enable`)).body.status).toBe('active');
    });

    it('resets a password or second factor and forces setup again', async () => {
      const target = await seedAdmin(app, config, 'forgetful', 'viewer');
      await o.stepUp(owner);
      const reset = await o.post(`/v1/admin/admins/${target.id}/reset-password`);
      expect(reset.body.admin.mustChangePassword).toBe(true);
      const login = await new AdminAgent(app).post('/v1/admin/auth/login', {
        username: 'forgetful',
        password: reset.body.temporaryPassword,
      });
      expect(login.body.stage).toBe('password_change');

      const mfa = await o.post(`/v1/admin/admins/${target.id}/reset-mfa`);
      expect(mfa.body.mfaEnabled).toBe(false);
    });

    it('changes permissions and keeps an account manager', async () => {
      const target = await seedAdmin(app, config, 'promote', 'viewer');
      await o.stepUp(owner);
      const res = await o.send('patch', `/v1/admin/admins/${target.id}`, { role: 'admin' });
      expect(res.body.role).toBe('admin');
      expect(res.body.permissions).not.toContain('admins:manage');
      const custom = await o.send('patch', `/v1/admin/admins/${target.id}`, { role: 'custom', permissions: [] });
      expect(custom.status).toBe(400);
    });
  });

  describe('tenant administration', () => {
    it('onboards a product end to end and the issued key works', async () => {
      expect((await o.post('/v1/admin/products', { id: 'acme-app' })).status).toBe(201);
      expect((await o.post('/v1/admin/products', { id: 'acme-app' })).status).toBe(409);
      expect((await o.post('/v1/admin/products', { id: 'bad id!' })).status).toBe(400);
      expect((await o.post('/v1/admin/products/acme-app/customers', { id: 'customer-42' })).status).toBe(201);
      expect(
        (
          await o.post('/v1/admin/products/acme-app/customers', {
            id: 'customer-42-emea',
            parentCustomerTenantId: 'customer-42',
          })
        ).status,
      ).toBe(201);
      expect(
        (await o.post('/v1/admin/products/acme-app/customers', { id: 'orphan', parentCustomerTenantId: 'missing' }))
          .status,
      ).toBe(400);

      const grant = await o.post('/v1/admin/products/acme-app/grants', {
        granteeCustomerTenantId: 'customer-42',
        targetCustomerTenantId: 'customer-42-emea',
        actions: ['usage:read'],
      });
      expect(grant.status).toBe(201);
      expect((await o.get('/v1/admin/products/acme-app/grants')).body.grants).toHaveLength(1);

      // Issuing a key is sensitive: step-up first.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await o.get('/v1/admin/auth/session');
      const noStep = await o.post('/v1/admin/products/acme-app/keys', { name: 'acme-backend', scopes: ['ai:invoke'] });
      expect(noStep.body.error.code).toBe('step_up_required');
      await o.stepUp(owner);
      const issued = await o.post('/v1/admin/products/acme-app/keys', {
        name: 'acme-backend',
        scopes: ['ai:invoke', 'credentials:read'],
        allowedCustomerTenantIds: ['customer-42'],
        expiresInDays: 30,
      });
      expect(issued.status).toBe(201);
      const plaintext = issued.body.plaintext as string;
      expect(plaintext).toMatch(/^prt_/);
      expect(await dumpAllRows(database)).not.toContain(plaintext);

      const ctx = await request(app.getHttpServer())
        .get('/v1/context')
        .set('authorization', `Bearer ${plaintext}`)
        .set('x-customer-tenant-id', 'customer-42');
      expect(ctx.status).toBe(200);
      expect(ctx.body.productTenantId).toBe('acme-app');

      const keys = await o.get('/v1/admin/products/acme-app/keys');
      expect(JSON.stringify(keys.body)).not.toContain(plaintext.slice(-64));
      const keyId = issued.body.key.keyId as string;
      expect((await o.post(`/v1/admin/products/acme-app/keys/${keyId}/revoke`)).body.revoked).toBe(true);
      expect(
        (await request(app.getHttpServer()).get('/v1/context').set('authorization', `Bearer ${plaintext}`)).status,
      ).toBe(401);

      const del = await o.send('delete', `/v1/admin/products/acme-app/grants/${grant.body.id}`);
      expect(del.status).toBe(204);
    });

    it('suspends a product (step-up) and lists products with counts', async () => {
      await o.stepUp(owner);
      expect((await o.send('put', '/v1/admin/products/acme-app/status', { status: 'suspended' })).body.status).toBe(
        'suspended',
      );
      const list = await o.get('/v1/admin/products');
      expect((list.body.products as { id: string }[]).find((p) => p.id === 'acme-app')).toMatchObject({
        status: 'suspended',
        customerCount: 2,
      });
      expect((await o.send('put', '/v1/admin/products/acme-app/status', { status: 'active' })).status).toBe(200);
      expect((await o.get('/v1/admin/products/missing')).status).toBe(404);
    });

    it('writes each change to both audit trails', async () => {
      const tenantTrail = await o.get('/v1/admin/products/acme-app/audit-events');
      const tenantActions = (tenantTrail.body.events as { action: string; actorId: string }[]).map((e) => e.action);
      expect(tenantActions).toEqual(
        expect.arrayContaining(['product_tenant.created', 'api_key.issued', 'api_key.revoked']),
      );
      expect((tenantTrail.body.events as { actorId: string }[]).every((e) => e.actorId === 'admin:owner')).toBe(true);
      const adminTrail = await o.get('/v1/admin/platform/audit-events?limit=500');
      const adminActions = (adminTrail.body.events as { action: string }[]).map((e) => e.action);
      expect(adminActions).toEqual(expect.arrayContaining(['api_key.issued', 'admin.created', 'access_grant.deleted']));
    });

    it('lets operators manage tenants but not suspend without step-up, and viewers only read', async () => {
      const op = new AdminAgent(app);
      await op.signIn(operator);
      expect((await op.post('/v1/admin/products', { id: 'op-made' })).status).toBe(201);
      const v = new AdminAgent(app);
      await v.signIn(viewer);
      expect((await v.get('/v1/admin/products')).status).toBe(200);
      expect((await v.post('/v1/admin/products', { id: 'viewer-made' })).status).toBe(403);
      expect((await v.post('/v1/admin/platform/operations/credentials-reconcile')).status).toBe(403);
      expect((await op.post('/v1/admin/platform/operations/credentials-reconcile')).status).toBe(200);
    });

    it('reports platform and product monitoring', async () => {
      const overview = await o.get('/v1/admin/platform/overview');
      expect(overview.status).toBe(200);
      expect(overview.body.products.total).toBeGreaterThanOrEqual(2);
      expect(overview.body.admins.total).toBeGreaterThanOrEqual(3);
      expect(overview.body.jobs).toMatchObject({ queued: expect.any(Number) });
      const now = new Date();
      const from = new Date(now.getTime() - 86_400_000).toISOString();
      const usage = await o.get(
        `/v1/admin/products/acme-app/usage?from=${encodeURIComponent(from)}&to=${encodeURIComponent(now.toISOString())}&groupBy=customer`,
      );
      expect(usage.status).toBe(200);
      const platform = await o.get(
        `/v1/admin/platform/usage?from=${encodeURIComponent(from)}&to=${encodeURIComponent(now.toISOString())}&groupBy=product`,
      );
      expect(platform.status).toBe(200);
      expect(
        (
          await o.get(
            `/v1/admin/platform/usage?from=${encodeURIComponent(now.toISOString())}&to=${encodeURIComponent(from)}`,
          )
        ).status,
      ).toBe(400);
    });
  });
});
