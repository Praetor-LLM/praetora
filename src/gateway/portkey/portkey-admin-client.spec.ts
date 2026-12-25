import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPortkeyStub, type PortkeyStub } from '../../../test/support/portkey-stub-server.js';
import { Secret } from '../../config/index.js';
import { PortkeyAdminClient, PortkeyAdminError } from './portkey-admin-client.js';

const ADMIN_KEY = 'pk-test-fake-admin-0000';
const PROVIDER_KEY = 'sk-test-fake-0000';
const WORKSPACE = 'ws-test-1234';

let stub: PortkeyStub;
const client = (over: Partial<ConstructorParameters<typeof PortkeyAdminClient>[0]> = {}) =>
  new PortkeyAdminClient({
    baseUrl: stub.baseUrl,
    apiKey: new Secret(ADMIN_KEY),
    workspaceId: WORKSPACE,
    baseBackoffMs: 1,
    maxBackoffMs: 5,
    ...over,
  });
const signal = () => new AbortController().signal;

beforeAll(async () => {
  stub = await startPortkeyStub();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => {
  stub.requests.length = 0;
  stub.adminHandler = () => ({ status: 200, body: {} });
});

describe('PortkeyAdminClient requests', () => {
  it('creates a workspace-level integration with the provisioning key', async () => {
    stub.adminHandler = () => ({ status: 200, body: { id: 'int-uuid', slug: 'cred-abc' } });
    const created = await client().createIntegration(
      { slug: 'cred-abc', name: 'cred-abc', aiProviderId: 'openai', key: new Secret(PROVIDER_KEY) },
      signal(),
    );
    expect(created).toEqual({ id: 'int-uuid', slug: 'cred-abc' });
    const req = stub.requests.at(-1)!;
    expect([req.method, req.url]).toEqual(['POST', '/v1/integrations']);
    expect(req.headers['x-portkey-api-key']).toBe(ADMIN_KEY);
    expect(req.body).toEqual({
      name: 'cred-abc',
      slug: 'cred-abc',
      ai_provider_id: 'openai',
      key: PROVIDER_KEY,
      workspace_id: WORKSPACE,
    });
  });

  it('enables the integration for the workspace without Portkey creating a default provider', async () => {
    await client().enableForWorkspace('cred-abc', signal());
    const req = stub.requests.at(-1)!;
    expect([req.method, req.url]).toEqual(['PUT', '/v1/integrations/cred-abc/workspaces']);
    expect(req.body).toEqual({ workspaces: [{ id: WORKSPACE, enabled: true }], create_default_provider: false });
  });

  it('creates and deletes providers by slug in the workspace', async () => {
    stub.adminHandler = () => ({ status: 200, body: { id: 'prov-uuid', slug: 'cred-abc' } });
    await client().createProvider({ slug: 'cred-abc', name: 'cred-abc', integrationSlug: 'cred-abc' }, signal());
    expect(stub.requests.at(-1)!.body).toEqual({
      name: 'cred-abc',
      slug: 'cred-abc',
      integration_id: 'cred-abc',
      workspace_id: WORKSPACE,
    });
    await client().deleteProvider('cred-abc', signal());
    const del = stub.requests.at(-1)!;
    expect([del.method, del.url]).toEqual(['DELETE', `/v1/providers/cred-abc?workspace_id=${WORKSPACE}`]);
  });

  it('rotates by updating the integration key and deletes integrations', async () => {
    await client().rotateIntegrationKey('cred-abc', new Secret('sk-test-fake-1111'), signal());
    expect(stub.requests.at(-1)).toMatchObject({
      method: 'PUT',
      url: '/v1/integrations/cred-abc',
      body: { key: 'sk-test-fake-1111' },
    });
    await client().deleteIntegration('cred-abc', signal());
    expect(stub.requests.at(-1)).toMatchObject({ method: 'DELETE', url: '/v1/integrations/cred-abc' });
  });

  it('returns only a last-four hint from masked_key', async () => {
    stub.adminHandler = () => ({
      status: 200,
      body: { slug: 'cred-abc', status: 'active', masked_key: 'sk-*****0000' },
    });
    expect(await client().getIntegration('cred-abc', signal())).toEqual({
      slug: 'cred-abc',
      status: 'active',
      keyHint: '0000',
    });
  });

  it('encodes slugs in paths', async () => {
    await client().deleteIntegration('a/../b', signal());
    expect(stub.requests.at(-1)!.url).toBe('/v1/integrations/a%2F..%2Fb');
  });

  it('never uses the legacy virtual-keys endpoints', async () => {
    stub.adminHandler = () => ({ status: 200, body: { id: 'x', slug: 'x' } });
    const c = client();
    await c.createIntegration(
      { slug: 'x', name: 'x', aiProviderId: 'openai', key: new Secret(PROVIDER_KEY) },
      signal(),
    );
    await c.enableForWorkspace('x', signal());
    await c.createProvider({ slug: 'x', name: 'x', integrationSlug: 'x' }, signal());
    await c.deleteProvider('x', signal());
    await c.deleteIntegration('x', signal());
    expect(stub.requests.map((r) => r.url).join(' ')).not.toMatch(/virtual/);
  });
});

describe('PortkeyAdminClient errors and retries', () => {
  it('retries HTTP 429 with bounded backoff, then succeeds', async () => {
    stub.adminHandler = (_req, attempt) =>
      attempt < 3 ? { status: 429, headers: { 'retry-after': '0' } } : { status: 200 };
    await client().deleteIntegration('cred-retry', signal());
    expect(stub.requests.filter((r) => r.url === '/v1/integrations/cred-retry')).toHaveLength(3);
  });

  it('gives up after maxAttempts with rate_limited', async () => {
    stub.adminHandler = () => ({ status: 429 });
    const error = await client({ maxAttempts: 2 })
      .deleteIntegration('cred-limited', signal())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PortkeyAdminError);
    expect(error).toMatchObject({ kind: 'rate_limited', status: 429, operation: 'deleteIntegration' });
    expect(stub.requests).toHaveLength(2);
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [404, 'not_found'],
    [409, 'conflict'],
    [400, 'invalid'],
    [503, 'unavailable'],
  ] as const)('maps HTTP %i to %s without retrying', async (status, kind) => {
    stub.adminHandler = () => ({ status, body: { message: `echo ${PROVIDER_KEY}` } });
    const error = await client()
      .getIntegration('cred-x', signal())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ kind, status });
    expect(stub.requests).toHaveLength(1);
  });

  it('reports malformed responses', async () => {
    stub.adminHandler = () => ({ status: 200, body: { unexpected: true } });
    await expect(
      client().createProvider({ slug: 's', name: 's', integrationSlug: 'i' }, signal()),
    ).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('never exposes the admin key or the provider key in errors', async () => {
    stub.adminHandler = () => ({ status: 400, body: { message: `bad key ${PROVIDER_KEY}` } });
    const error = (await client()
      .createIntegration({ slug: 's', name: 's', aiProviderId: 'openai', key: new Secret(PROVIDER_KEY) }, signal())
      .catch((e: unknown) => e)) as PortkeyAdminError;
    const rendered = [error.message, inspect(error, { depth: 5 }), JSON.stringify(error)].join(' ');
    expect(rendered).not.toContain(ADMIN_KEY);
    expect(rendered).not.toContain(PROVIDER_KEY);
  });

  it('stops retrying when the signal aborts', async () => {
    stub.adminHandler = () => ({ status: 429, headers: { 'retry-after': '60' } });
    const controller = new AbortController();
    const pending = client({ maxBackoffMs: 60_000 }).deleteIntegration('cred-abort', controller.signal);
    setTimeout(() => controller.abort(), 30);
    const started = Date.now();
    await expect(pending).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
