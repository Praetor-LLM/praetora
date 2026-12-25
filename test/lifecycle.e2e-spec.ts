import { expect, it, vi } from 'vitest';
import { settle } from './support/settle.js';
import { PostgresUsageLedger } from '../src/data-plane/index.js';
import { AdminAgent, seedAdmin, useAdminClock } from './support/admin.js';
import { createTestApp } from './support/create-test-app.js';

it('audits lifecycle changes and independently enforces product and organization holds', async () => {
  useAdminClock();
  const { app, config, database } = await createTestApp();
  const ledger = new PostgresUsageLedger(database, {
    flushMs: 1000,
    batchSize: 10,
    queueLimit: 100,
    counterCacheMs: 0,
  });
  try {
    const member = await seedAdmin(app, config, 'delegate', 'member');
    const owner = new AdminAgent(app);
    await owner.signIn(await seedAdmin(app, config, 'root', 'owner'));
    const user = new AdminAgent(app);
    await user.signIn(member);
    const url = '/v1/admin/organizations';
    const create = { action: 'create', organizationId: 'team' };
    expect((await user.post(url, create)).status).toBe(403);
    expect((await owner.post(url, { ...create, organizationId: 'bad id' })).status).toBe(400);
    expect((await owner.post(url, create)).status).toBe(200);
    expect((await owner.post(url, create)).status).toBe(409);
    const membership = { action: 'membership', organizationId: 'team', adminId: member.id, role: 'admin' };
    expect((await owner.post(url, membership)).status).toBe(200);
    const headers = {
      'x-praetor-organization': 'team',
      'x-praetor-admin': '1',
      'x-csrf-token': user.csrf!,
      cookie: user.cookie!,
    };
    const products = '/v1/admin/products';
    const created = await app.inject({ headers, method: 'POST', url: products, payload: { id: 'sample' } });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ id: string }>().id;
    expect((await user.inProduct(id, 'put', '/v1/billing-policy', { byokPayer: 'platform' })).status).toBe(403);
    const admission = { organization: { id: 'team', revision: 1 }, platformFunded: false, firstAttempt: true };
    const status = products + '/' + id + '/status';
    expect(await ledger.canDispatch(id, null, admission)).toBe(true);
    expect((await owner.send('put', status, { status: 'suspended' })).status).toBe(200);
    const activation = await app.inject({ headers, method: 'PUT', url: status, payload: { status: 'active' } });
    expect(activation.json()).toMatchObject({ status: 'suspended' });
    expect(await ledger.canDispatch(id, null, admission)).toBe(false);
    expect((await user.inProduct(id, 'get', '/v1/context')).status).toBe(403);
    expect((await owner.send('put', status, { status: 'active' })).status).toBe(200);
    expect((await user.inProduct(id, 'get', '/v1/context')).status).toBe(200);
    const change = (value: string) => owner.post(url, { action: 'status', organizationId: 'team', status: value });
    expect((await change('suspended')).status).toBe(200);
    expect((await app.inject({ headers, url: products })).statusCode).toBe(403);
    expect((await user.inProduct(id, 'get', '/v1/context')).status).toBe(403);
    expect(await ledger.canDispatch(id, null, admission)).toBe(false);
    expect((await change('active')).status).toBe(200);
    expect(await ledger.canDispatch(id, null, admission)).toBe('stale');
    admission.organization.revision = 3;
    expect(await ledger.canDispatch(id, null, admission)).toBe(true);
    for (const purpose of ['personal', 'service']) {
      const issued = await app.inject({
        headers,
        url: products + '/' + id + '/keys',
        method: 'POST',
        payload: { purpose, name: purpose, responsibleOwner: 'ops', scopes: ['ai:invoke'] },
      });
      expect(issued.statusCode).toBe(201);
    }
    expect((await owner.inProduct(id, 'put', '/v1/billing-policy', { byokPayer: 'platform' })).status).toBe(403);
    const policy = {
      action: 'policy',
      organizationId: 'team',
      expectedRevision: 3,
      entitled: false,
      allowedModels: [],
      platformFunding: false,
      dailyRequests: 1,
    };
    expect((await owner.post(url, policy)).status).toBe(200);
    expect((await owner.post(url, policy)).status).toBe(409);
    expect((await user.inProduct(id, 'get', '/v1/context')).status).toBe(403);
    expect(await ledger.canDispatch(id, null, admission)).toBe(false);
    expect((await owner.post(url, { ...policy, entitled: true, expectedRevision: 4 })).status).toBe(200);
    expect((await user.inProduct(id, 'get', '/v1/models')).body).toMatchObject({ models: [] });
    const widening = await user.inProduct(id, 'put', '/v1/model-policy', { allowedModels: ['openai/gpt-4o-mini'] });
    expect(widening.status).toBe(400);
    expect(widening.body.error.code).toBe('invalid_model_policy');
    await settle(app);
    const docs = await database.client.query('select document from policy_snapshots where product_tenant_id=$1', [id]);
    expect(docs.rows).toHaveLength(3);
    for (const doc of docs.rows)
      expect(doc).toMatchObject({ document: { snapshotVersion: 2, organization: { id: 'team', revision: 5 } } });
    expect(docs.rows).toContainEqual(
      expect.objectContaining({
        document: expect.objectContaining({
          kind: 'scope',
          allowedModelIds: [],
          payers: expect.objectContaining({ platform_managed: 'product_tenant' }),
        }),
      }),
    );
    admission.organization.revision = 5;
    expect(await ledger.canDispatch(id, null, { ...admission, platformFunded: true })).toBe(false);
    const second = await app.inject({ headers, method: 'POST', url: products, payload: { id: 'second' } });
    const ids = [id, second.json<{ id: string }>().id];
    const slots = await Promise.all(ids.map((product) => ledger.canDispatch(product, null, admission)));
    expect(slots).toEqual(expect.arrayContaining([true, 'limit']));
    expect(await ledger.canDispatch(ids[slots.indexOf(true)]!, null, { ...admission, firstAttempt: false })).toBe(true);
    const link = await owner.post(url, { action: 'link', adminId: member.id, issuer: 'test', subject: 'opaque-42' });
    expect(link.status).toBe(200);
    expect((await owner.post(url, { action: 'unlink', adminId: member.id, linkId: link.body.linkId })).status).toBe(
      200,
    );
    expect((await owner.post(url, { ...membership, role: null })).status).toBe(200);
    expect((await owner.get(url)).body).toMatchObject({ memberships: [], links: [] });
    expect((await database.client.query('select purpose,status from platform_api_keys order by purpose')).rows).toEqual(
      [
        { purpose: 'personal', status: 'revoked' },
        { purpose: 'service', status: 'active' },
      ],
    );
    const audit = await database.client.query(
      "select action,metadata from admin_audit_events where action like 'organization.%'",
    );
    expect(audit.rows).toHaveLength(9);
    expect(JSON.stringify(audit.rows)).not.toContain('opaque-42');
  } finally {
    await ledger.stop();
    await app.close();
    vi.useRealTimers();
  }
}, 30000);
