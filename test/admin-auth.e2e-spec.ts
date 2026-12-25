import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AdminRepository, hashPassword, permissionsFor } from '../src/admin-auth/index.js';
import { type AppConfig } from '../src/config/index.js';
import { AdminAgent, advance, nextCode, seedAdmin, type SeededAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';
import { dumpAllRows, type TestDatabase } from './support/database.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

// Platform administrator sign-in, second factor, sessions and throttling (ADR 0020).
describe('Admin authentication (e2e)', () => {
  let app: NestFastifyApplication;
  let config: AppConfig;
  let database: TestDatabase;
  let owner: SeededAdmin;
  let seeded: SeededTenancy;

  beforeAll(async () => {
    useAdminClock();
    ({ app, config, database } = await createTestApp({ env: { ADMIN_LOGIN_MAX_PER_IP: '1000' } }));
    owner = await seedAdmin(app, config, 'owner', 'owner');
    seeded = await seedTenancy(app);
  });

  afterAll(async () => {
    await app.close();
    vi.useRealTimers();
  });

  it('walks a new account through password change, authenticator setup and recovery codes', async () => {
    const repo = app.get(AdminRepository);
    const temp = 'Temp-Password-For-New-Account-1';
    await repo.create({
      username: 'newbie',
      displayName: 'New Admin',
      passwordHash: await hashPassword(temp),
      role: 'viewer',
      permissions: permissionsFor('viewer'),
      createdBy: null,
    });
    const agent = new AdminAgent(app);

    const login = await agent.post('/v1/admin/auth/login', { username: 'newbie', password: temp });
    expect(login.status).toBe(200);
    expect(login.body.stage).toBe('password_change');
    const setCookie = String(login.headers['set-cookie']);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');

    // Nothing else is reachable before sign-in completes.
    expect((await agent.get('/v1/admin/admins')).body.error.code).toBe('sign_in_incomplete');

    const weak = await agent.post('/v1/admin/auth/password', { currentPassword: temp, newPassword: 'short' });
    expect(weak.status).toBe(400);
    const changed = await agent.post('/v1/admin/auth/password', {
      currentPassword: temp,
      newPassword: 'a much better passphrase',
    });
    expect(changed.status).toBe(200);
    expect(changed.body.stage).toBe('mfa_enrollment');

    const enroll = await agent.post('/v1/admin/auth/mfa/enroll');
    expect(enroll.status).toBe(200);
    expect(enroll.body.otpauthUri).toContain('otpauth://totp/');
    const secret = enroll.body.secret as string;

    expect((await agent.post('/v1/admin/auth/mfa/enroll/confirm', { code: '000000' })).status).toBe(401);
    const confirm = await agent.post('/v1/admin/auth/mfa/enroll/confirm', { code: nextCode(secret) });
    expect(confirm.status).toBe(200);
    expect(confirm.body.stage).toBe('active');
    expect(confirm.body.recoveryCodes).toHaveLength(10);

    const session = await agent.get('/v1/admin/auth/session');
    expect(session.body.stage).toBe('active');
    expect(session.body.admin).toMatchObject({ username: 'newbie', mfaEnabled: true, mustChangePassword: false });
    expect(session.body.recoveryCodesRemaining).toBe(10);
    expect((await agent.get('/v1/admin/admins')).status).toBe(200);

    // A recovery code signs in exactly once.
    const recovery = (confirm.body.recoveryCodes as string[])[0]!;
    const again = new AdminAgent(app);
    await again.post('/v1/admin/auth/login', { username: 'newbie', password: 'a much better passphrase' });
    expect((await again.post('/v1/admin/auth/mfa', { recoveryCode: recovery })).body.stage).toBe('active');
    const third = new AdminAgent(app);
    await third.post('/v1/admin/auth/login', { username: 'newbie', password: 'a much better passphrase' });
    expect((await third.post('/v1/admin/auth/mfa', { recoveryCode: recovery })).status).toBe(401);

    // Nothing secret is stored in plaintext.
    const rows = await dumpAllRows(database);
    for (const value of [temp, 'a much better passphrase', secret, recovery, recovery.replace('-', '')]) {
      expect(rows).not.toContain(value);
    }
    // A plain hash of a recovery code could be guessed offline from a copy of the database.
    expect(rows).not.toContain(createHash('sha256').update(recovery.replace('-', '')).digest('hex'));
    const token = String(again.cookie).split('=')[1]!;
    expect(rows).not.toContain(token);
  });

  it('rejects wrong and replayed TOTP codes', async () => {
    const agent = new AdminAgent(app);
    await agent.post('/v1/admin/auth/login', { username: owner.username, password: owner.password });
    expect((await agent.post('/v1/admin/auth/mfa', { code: '123456' })).body.error.code).toBe('invalid_code');
    const code = nextCode(owner.totpSecret);
    expect((await agent.post('/v1/admin/auth/mfa', { code })).body.stage).toBe('active');

    const replay = new AdminAgent(app);
    await replay.post('/v1/admin/auth/login', { username: owner.username, password: owner.password });
    expect((await replay.post('/v1/admin/auth/mfa', { code })).status).toBe(401);
    await app.get(AdminRepository).clearFailures(owner.id);
  });

  it('gives the same answer for unknown users and wrong passwords', async () => {
    const agent = new AdminAgent(app);
    const unknown = await agent.post('/v1/admin/auth/login', { username: 'nobody', password: 'whatever-password' });
    const wrong = await agent.post('/v1/admin/auth/login', { username: owner.username, password: 'wrong-password!' });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
    await app.get(AdminRepository).clearFailures(owner.id);
  });

  it('locks an account after repeated failures, even for the right password', async () => {
    const victim = await seedAdmin(app, config, 'lockme', 'viewer');
    const agent = new AdminAgent(app);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push(
        (await agent.post('/v1/admin/auth/login', { username: 'lockme', password: 'bad-password-1' })).status,
      );
    }
    expect(statuses).toEqual([401, 401, 401, 401, 429]);
    const right = await agent.post('/v1/admin/auth/login', { username: 'lockme', password: victim.password });
    expect(right.status).toBe(429);
    expect(right.headers['retry-after']).toBeDefined();
    // Unknown usernames behave the same way.
    const ghost: number[] = [];
    for (let i = 0; i < 5; i++) {
      ghost.push((await agent.post('/v1/admin/auth/login', { username: 'ghost', password: 'bad-password-1' })).status);
    }
    expect(ghost).toEqual([401, 401, 401, 401, 429]);
    // The lock expires.
    advance(16 * 60_000);
    expect((await agent.post('/v1/admin/auth/login', { username: 'lockme', password: victim.password })).status).toBe(
      200,
    );
  });

  it('needs the client header on every admin request and an anti-CSRF token on changes', async () => {
    const plain = await request(app.getHttpServer())
      .post('/v1/admin/auth/login')
      .send({ username: owner.username, password: owner.password });
    expect(plain.status).toBe(401);

    const agent = new AdminAgent(app);
    await agent.signIn(owner);
    agent.csrf = undefined;
    const res = await agent.post('/v1/admin/products', { id: 'csrf-test' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('csrf_failed');
    agent.csrf = 'forged-token';
    expect((await agent.post('/v1/admin/products', { id: 'csrf-test' })).body.error.code).toBe('csrf_failed');
  });

  it('keeps product keys and admin sessions apart', async () => {
    const asProduct = await request(app.getHttpServer())
      .get('/v1/admin/admins')
      .set('x-praetor-admin', '1')
      .set('authorization', `Bearer ${seeded.keys.full}`);
    expect(asProduct.status).toBe(401);
    expect(asProduct.body.error.code).toBe('admin_unauthenticated');

    const agent = new AdminAgent(app);
    await agent.signIn(owner);
    const tenantRoute = await request(app.getHttpServer()).get('/v1/context').set('cookie', agent.cookie!);
    expect(tenantRoute.status).toBe(401);
  });

  it('ends idle sessions, signs out and revokes other sessions on password change', async () => {
    const a = new AdminAgent(app);
    await a.signIn(owner);
    advance(31 * 60_000);
    expect((await a.get('/v1/admin/auth/session')).status).toBe(401);

    const b = new AdminAgent(app);
    await b.signIn(owner);
    const oldCookie = b.cookie;
    expect((await b.post('/v1/admin/auth/logout')).status).toBe(200);
    b.cookie = oldCookie;
    expect((await b.get('/v1/admin/auth/session')).status).toBe(401);

    const c = new AdminAgent(app);
    const d = new AdminAgent(app);
    await c.signIn(owner);
    await d.signIn(owner);
    const next = 'another long passphrase';
    expect(
      (await c.post('/v1/admin/auth/password', { currentPassword: owner.password, newPassword: next })).status,
    ).toBe(200);
    expect((await c.get('/v1/admin/auth/session')).status).toBe(200);
    expect((await d.get('/v1/admin/auth/session')).status).toBe(401);
    owner = { ...owner, password: next };
  });

  it('lists and revokes only the caller’s own sessions', async () => {
    const a = new AdminAgent(app);
    const b = new AdminAgent(app);
    await a.signIn(owner);
    await b.signIn(owner);
    const list = await a.get('/v1/admin/auth/sessions');
    const other = (list.body.sessions as { id: string; current: boolean }[]).find((s) => !s.current)!;
    expect(other).toBeDefined();
    expect((await a.post(`/v1/admin/auth/sessions/${other.id}/revoke`)).body.revoked).toBe(true);

    const viewer = await seedAdmin(app, config, 'session-viewer', 'viewer');
    const v = new AdminAgent(app);
    await v.signIn(viewer);
    const current = (list.body.sessions as { id: string; current: boolean }[]).find((s) => s.current)!;
    expect((await v.post(`/v1/admin/auth/sessions/${current.id}/revoke`)).body.revoked).toBe(false);
    expect((await a.get('/v1/admin/auth/session')).status).toBe(200);
  });

  it('records sign-in activity in the administrator audit trail', async () => {
    const agent = new AdminAgent(app);
    await agent.signIn(owner);
    const events = await agent.get('/v1/admin/platform/audit-events?limit=200');
    const actions = (events.body.events as { action: string }[]).map((e) => e.action);
    expect(actions).toContain('admin.signed_in');
    expect(actions).toContain('admin.sign_in');
    expect(actions).toContain('admin.mfa_enrolled');
  });
});

describe('Admin sign-in rate limit per IP (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp({ env: { ADMIN_LOGIN_MAX_PER_IP: '3' } }));
  });

  afterAll(async () => {
    await app.close();
  });

  it('throttles sign-in attempts from one address', async () => {
    const agent = new AdminAgent(app);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push(
        (await agent.post('/v1/admin/auth/login', { username: `user${i}`, password: 'some-password' })).status,
      );
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
  });
});
