import { expect, it, vi } from 'vitest';
import { AdminAgent, seedAdmin, nextCode, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';

it('requires a linked member plus MFA and lets a host veto only authorized operations', async () => {
  useAdminClock();
  const allows = vi.fn((_org: string, permission: string) => Promise.resolve(permission === 'tenants:read'));
  const { app, database, config } = await createTestApp({
    extensions: {
      identity: { verify: (token) => Promise.resolve({ issuer: 'test', subject: token }) },
      entitlements: { allows },
    },
  });
  try {
    const member = await seedAdmin(app, config, 'linked', 'member');
    await seedAdmin(app, config, 'operator', 'owner');
    await database.client.exec(`
    insert into external_identities(issuer,subject,admin_id) select 'test',username,id from platform_admins;
    insert into organization_memberships(admin_id,organization_id,role) select id,'default','admin' from platform_admins where username='linked';`);
    const agent = new AdminAgent(app);
    const exchange = (token: string) => agent.post('/v1/admin/auth/login', { token });
    expect((await exchange('missing')).status).toBe(401);
    expect((await exchange('operator')).status).toBe(401);
    expect((await exchange('linked')).body.stage).toBe('mfa');
    expect((await agent.get('/v1/admin/auth/memberships')).status).toBe(403);
    expect((await agent.post('/v1/admin/auth/mfa', { code: nextCode(member.totpSecret) })).body.stage).toBe('active');
    const headers = {
      cookie: agent.cookie!,
      'x-csrf-token': agent.csrf!,
      'x-praetor-admin': '1',
      'x-praetor-organization': 'default',
    };
    const url = '/v1/admin/products';
    expect((await app.inject({ url, headers: { ...headers, 'x-praetor-organization': 'other' } })).statusCode).toBe(
      403,
    );
    expect(allows).not.toHaveBeenCalled();
    expect((await app.inject({ url, headers })).statusCode).toBe(200);
    expect((await app.inject({ url, headers, method: 'POST', payload: { id: 'blocked' } })).statusCode).toBe(403);
    expect(allows).toHaveBeenCalledWith('default', 'tenants:manage', expect.any(AbortSignal));
  } finally {
    await app.close();
    vi.useRealTimers();
  }
}, 30000);

it('prevents external sessions inheriting installation authority before or after MFA', async () => {
  useAdminClock();
  const { app, config, database } = await createTestApp({
    extensions: {
      authentication: 'external-only',
      identity: { verify: (token) => Promise.resolve({ issuer: 'test', subject: token }) },
    },
  });
  try {
    const member = await seedAdmin(app, config, 'external', 'member');
    await database.client.query(
      "insert into external_identities(issuer,subject,admin_id) values ('test','linked',$1)",
      [member.id],
    );
    const pending = new AdminAgent(app),
      active = new AdminAgent(app);
    expect(
      (await active.post('/v1/admin/auth/login', { username: member.username, password: member.password })).status,
    ).toBe(401);
    for (const a of [pending, active])
      expect((await a.post('/v1/admin/auth/login', { token: 'linked' })).body.stage).toBe('mfa');
    expect((await active.post('/v1/admin/auth/mfa', { code: nextCode(member.totpSecret) })).body.stage).toBe('active');
    const operator = new AdminAgent(app);
    await operator.signIn(await seedAdmin(app, config, 'root', 'owner'));
    expect((await operator.send('patch', '/v1/admin/admins/' + member.id, { role: 'owner' })).status).toBe(200);
    expect((await active.get('/v1/admin/admins')).status).toBe(401);
    expect((await pending.post('/v1/admin/auth/mfa', { code: nextCode(member.totpSecret) })).status).toBe(401);
    expect((await active.post('/v1/admin/auth/login', { token: 'linked' })).status).toBe(401);
  } finally {
    await app.close();
    vi.useRealTimers();
  }
}, 30000);

it('bounds provider failures, redacts exchanges and serializes the last product slot', async () => {
  useAdminClock();
  let cancelled = false;
  const { app, database, config } = await createTestApp({
    extensions: {
      timeoutMs: 50,
      identity: {
        verify: (_token, signal) =>
          new Promise(() => {
            signal.addEventListener('abort', () => {
              cancelled = true;
            });
          }),
      },
      entitlements: { allows: () => Promise.resolve(true), productLimit: () => Promise.resolve(1) },
    },
  });
  try {
    const agent = new AdminAgent(app);
    const token = 'sensitive-token';
    expect((await agent.post('/v1/admin/auth/login', { token })).status).toBe(503);
    expect(cancelled).toBe(true);
    const audits = await database.client.query(
      "select * from admin_audit_events where action='admin.external_exchange'",
    );
    expect(audits.rows).toHaveLength(1);
    expect(JSON.stringify(audits.rows)).not.toContain(token);
    const member = await seedAdmin(app, config, 'limited', 'member');
    await database.client.query(
      "insert into organization_memberships(admin_id,organization_id,role) values ($1,'default','admin')",
      [member.id],
    );
    await agent.signIn(member);
    const headers = {
      'x-praetor-admin': '1',
      'x-praetor-organization': 'default',
      cookie: agent.cookie!,
      'x-csrf-token': agent.csrf!,
    };
    const results = await Promise.all(
      ['first', 'second'].map((id) =>
        app.inject({ url: '/v1/admin/products', method: 'POST', headers, payload: { id } }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 429]);
  } finally {
    await app.close();
    vi.useRealTimers();
  }
}, 30000);

it('requires fresh verified MFA for passwordless members and checks link and status on every session', async () => {
  const { app, database } = await createTestApp({
    extensions: {
      authentication: 'hybrid',
      identity: {
        verify: (token) =>
          Promise.resolve({
            issuer: 'fake',
            subject: 'one',
            mfaVerifiedAt: Date.now() + (token === 'fresh' ? 0 : 3600000),
          }),
      },
    },
  });
  try {
    await database.client
      .exec(`insert into platform_admins(username,display_name,role,permissions,must_change_password) values ('first','First','member','{}',false);
 insert into external_identities(issuer,subject,admin_id) select 'fake','one',id from platform_admins where username='first';`);
    const a = new AdminAgent(app);
    const login = '/v1/admin/auth/login';
    expect((await a.post(login, { username: 'first', password: 'test' })).status).toBe(401);
    expect((await a.post(login, { token: 'future' })).status).toBe(401);
    expect((await a.post(login, { token: 'fresh' })).body.stage).toBe('active');
    expect((await a.get('/v1/admin/auth/session')).status).toBe(200);
    await database.client.exec("delete from external_identities where issuer='fake'");
    expect((await a.get('/v1/admin/auth/session')).status).toBe(401);
  } finally {
    await app.close();
  }
}, 30000);
