import { sql } from 'drizzle-orm';
import { it, expect, vi } from 'vitest';
import { DATABASE, type Database } from '../src/database/index.js';
import { OrganizationHost } from '../src/host-v1.js';
import { AdminAgent, seedAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';

it('transfers ownership in standalone mode and rejects missing, foreign or elevated authority', async () => {
  useAdminClock();
  const { app, config } = await createTestApp();
  try {
    const owner = new AdminAgent(app);
    await owner.signIn(await seedAdmin(app, config, 'operator-one', 'owner'));
    const a = await seedAdmin(app, config, 'alice', 'member');
    const b = await seedAdmin(app, config, 'bob', 'member');
    const base = '/v1/admin/organizations';
    expect((await owner.post(base, { action: 'create', organizationId: 'second' })).status).toBe(200);
    expect(
      (await owner.post(base, { action: 'membership', organizationId: 'second', role: 'owner', adminId: a.id })).status,
    ).toBe(200);
    const user = new AdminAgent(app);
    await user.signIn(a);
    const change = async (adminId: string, role: string | null, org = 'second') =>
      (
        await app.inject({
          url: '/v1/admin/team',
          method: 'POST',
          headers: {
            'x-praetor-admin': '1',
            'x-praetor-organization': org,
            cookie: user.cookie!,
            'x-csrf-token': user.csrf!,
          },
          payload: { action: 'membership', adminId, role },
        })
      ).statusCode;
    expect((await user.get('/v1/admin/team')).status).toBe(403);
    expect(await change(b.id, 'viewer', 'default')).toBe(403);
    expect(await change(a.id, null)).toBe(409);
    expect(await change(b.id, 'owner')).toBe(200);
    expect(await change(a.id, 'admin')).toBe(200);
    expect(await change(a.id, 'owner')).toBe(403);
    expect(await change(b.id, 'viewer')).toBe(403);
    expect((await user.post(base, { action: 'create', organizationId: 'other' })).status).toBe(403);
  } finally {
    await app.close();
    vi.useRealTimers();
  }
}, 60000);

it('keeps provisioning private, retries enrollment, rechecks capacity and consumes reservations once', async () => {
  let limit = 2;
  const { app, config } = await createTestApp({
    extensions: {
      provisioning: 'host-managed',
      authentication: 'external-only',
      identity: { verify: (subject) => Promise.resolve({ issuer: 'test', subject, mfaVerifiedAt: Date.now() }) },
      entitlements: {
        allows: () => Promise.resolve(true),
        memberLimit: () => (limit < 0 ? Promise.reject(new Error('offline')) : Promise.resolve(limit)),
      },
    },
  });
  try {
    const host = app.get(OrganizationHost);
    const operator = new AdminAgent(app);
    await operator.signIn(await seedAdmin(app, config, 'operator-host', 'owner'));
    expect(
      (await operator.post('/v1/admin/organizations', { action: 'create', organizationId: 'illegal' })).status,
    ).toBe(403);
    const first = await host.provision('operation-one');
    expect(await host.provision('operation-one')).toEqual(first);
    const org = first.id;
    const enroll = (subject: string) => host.enroll({ issuer: 'test', subject });
    const a = await enroll('alice'),
      b = await enroll('bob'),
      c = await enroll('carol');
    expect(await enroll('alice')).toEqual(a);
    await expect(host.membership(org, a.id, 'owner')).rejects.toThrow();
    const policy = {
      expectedRevision: first.policyRevision,
      entitled: true,
      dailyRequests: null,
      allowedModels: null,
      platformFunding: false,
      retrieval: false,
    };
    await host.policy(org, policy);
    await expect(host.policy(org, policy)).rejects.toThrow();
    await host.membership(org, a.id, 'owner');
    const agent = new AdminAgent(app);
    const bob = new AdminAgent(app);
    for (const [client, token] of [
      [agent, 'alice'],
      [bob, 'bob'],
    ] as const)
      expect((await client.post('/v1/admin/auth/login', { token })).body.stage).toBe('active');
    const send = (payload: object) =>
      app.inject({
        url: '/v1/admin/team',
        method: 'POST',
        headers: {
          'x-praetor-admin': '1',
          'x-praetor-organization': org,
          cookie: agent.cookie!,
          'x-csrf-token': agent.csrf!,
        },
        payload,
      });
    const invite = { action: 'invite', role: 'viewer', adminId: b.id };
    const reserved = await send(invite);
    expect(reserved.statusCode).toBe(200);
    await expect(host.membership(org, c.id, 'admin')).rejects.toThrow();
    const accept = () => bob.post('/v1/admin/auth/invitations', { id: reserved.json<{ id: string }>().id });
    limit = 1;
    expect((await accept()).status).toBe(429);
    limit = -1;
    expect((await accept()).status).toBe(503);
    limit = 2;
    expect((await accept()).status).toBe(200);
    expect((await accept()).status).toBe(404);
    await host.membership(org, b.id, null);
    const again = await send(invite);
    expect((await send({ action: 'cancel', id: again.json<{ id: string }>().id })).statusCode).toBe(200);
    await host.membership(org, c.id, 'admin');
    await host.status(org, 'suspended');
    expect((await send(invite)).statusCode).toBe(403);
    expect((await agent.get('/v1/admin/auth/memberships')).body.memberships).toEqual([]);
    await host.revoke(a.id);
    expect((await agent.get('/v1/admin/auth/session')).status).toBe(401);
  } finally {
    await app.close();
  }
}, 60000);

// Inference admission locks the organization row, so a slow provider must never be awaited while it is held.
it('asks for member capacity without holding the organization transaction', async () => {
  let db: Database | undefined;
  const { app } = await createTestApp({
    extensions: {
      provisioning: 'host-managed',
      authentication: 'external-only',
      timeoutMs: 1000,
      identity: { verify: (subject) => Promise.resolve({ issuer: 'test', subject }) },
      entitlements: {
        allows: () => Promise.resolve(true),
        // PGlite has one connection: this query can only finish if no transaction is open.
        memberLimit: async () => {
          await db!.execute(sql`select 1`);
          return 1;
        },
      },
    },
  });
  try {
    db = app.get<Database>(DATABASE);
    const host = app.get(OrganizationHost);
    const org = await host.provision('operation-lock');
    await host.policy(org.id, {
      expectedRevision: org.policyRevision,
      entitled: true,
      platformFunding: false,
      allowedModels: null,
      dailyRequests: null,
    });
    const user = await host.enroll({ issuer: 'test', subject: 'dana' });
    await expect(host.membership(org.id, user.id, 'owner')).resolves.toEqual({ ok: true });
  } finally {
    await app.close();
  }
}, 60000);
