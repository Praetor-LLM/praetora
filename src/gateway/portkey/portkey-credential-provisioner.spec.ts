import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPortkeyStub, type PortkeyStub, type RecordedRequest } from '../../../test/support/portkey-stub-server.js';
import { Secret } from '../../config/index.js';
import { CredentialProvisioningError } from '../credential-provisioner.js';
import { PortkeyAdminClient } from './portkey-admin-client.js';
import { PortkeyCredentialProvisioner, portkeySlug } from './portkey-credential-provisioner.js';

const ID = '11111111-2222-4333-8444-555555555555';
const SLUG = `cred-${ID}`;
const KEY = 'sk-test-fake-0000';

let stub: PortkeyStub;
const provisioner = () =>
  new PortkeyCredentialProvisioner(
    new PortkeyAdminClient({
      baseUrl: stub.baseUrl,
      apiKey: new Secret('pk-test-fake-prov-0000'),
      workspaceId: 'ws-test',
      baseBackoffMs: 1,
      maxBackoffMs: 2,
    }),
  );
const signal = () => new AbortController().signal;
const calls = () => stub.requests.map((r) => `${r.method} ${r.url.split('?')[0]!.replace('/v1', '')}`);

type Route = (req: RecordedRequest) => { status: number; body?: unknown } | undefined;
function routes(...handlers: Route[]) {
  stub.adminHandler = (req) => {
    for (const h of handlers) {
      const answer = h(req);
      if (answer !== undefined) return answer;
    }
    if (req.method === 'POST') return { status: 200, body: { id: 'uuid-1', slug: SLUG } };
    if (req.method === 'GET') return { status: 200, body: { slug: SLUG, masked_key: 'sk-****0000' } };
    return { status: 200, body: {} };
  };
}
const on =
  (method: string, path: string, status: number): Route =>
  (req) =>
    req.method === method && req.url.split('?')[0] === `/v1${path}`
      ? { status, body: { message: `echo ${KEY}` } }
      : undefined;

beforeAll(async () => {
  stub = await startPortkeyStub();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => {
  stub.requests.length = 0;
  routes();
});

describe('PortkeyCredentialProvisioner', () => {
  it('derives Portkey slugs from the opaque credential ID only', () => {
    expect(portkeySlug(ID)).toBe(SLUG);
  });

  it('provisions integration → workspace access → provider and returns the slug and hint', async () => {
    const result = await provisioner().provision(
      { credentialId: ID, provider: 'mistral', key: new Secret(KEY) },
      signal(),
    );
    expect(result).toEqual({ gatewayReference: SLUG, keyHint: '0000' });
    expect(calls()).toEqual([
      'POST /integrations',
      `PUT /integrations/${SLUG}/workspaces`,
      'POST /providers',
      `GET /integrations/${SLUG}`,
    ]);
    expect(stub.requests[0]!.body).toMatchObject({ slug: SLUG, name: SLUG, ai_provider_id: 'mistral-ai', key: KEY });
  });

  it('completes a partial provisioning on retry, re-applying the submitted key', async () => {
    routes(on('POST', '/integrations', 409), on('POST', '/providers', 400));
    const result = await provisioner().provision(
      { credentialId: ID, provider: 'openai', key: new Secret(KEY) },
      signal(),
    );
    expect(result.gatewayReference).toBe(SLUG);
    expect(calls()).toEqual([
      'POST /integrations',
      `GET /integrations/${SLUG}`,
      `PUT /integrations/${SLUG}`,
      `PUT /integrations/${SLUG}/workspaces`,
      'POST /providers',
      `GET /providers/${SLUG}`,
      `GET /integrations/${SLUG}`,
    ]);
    expect(stub.requests[2]!.body).toEqual({ key: KEY });
  });

  it('reports a create failure when the resource does not exist after all', async () => {
    routes(on('POST', '/integrations', 400), on('GET', `/integrations/${SLUG}`, 404));
    await expect(
      provisioner().provision({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal()),
    ).rejects.toMatchObject({ kind: 'rejected' });
  });

  it('still succeeds when the key hint cannot be read', async () => {
    routes(on('GET', `/integrations/${SLUG}`, 500));
    const result = await provisioner().rotate({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal());
    expect(result).toEqual({ keyHint: undefined });
    expect(stub.requests[0]).toMatchObject({ method: 'PUT', url: `/v1/integrations/${SLUG}`, body: { key: KEY } });
  });

  it('deprovisions provider then integration and treats missing resources as done', async () => {
    routes(on('DELETE', `/providers/${SLUG}`, 404), on('DELETE', `/integrations/${SLUG}`, 404));
    await provisioner().deprovision({ credentialId: ID, provider: 'openai' }, signal());
    expect(calls()).toEqual([`DELETE /providers/${SLUG}`, `DELETE /integrations/${SLUG}`]);
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [429, 'rate_limited'],
    [503, 'unavailable'],
    [422, 'rejected'],
  ] as const)('translates HTTP %i into a %s provisioning error without leaking keys', async (status, kind) => {
    routes(on('PUT', `/integrations/${SLUG}`, status));
    const error = (await provisioner()
      .rotate({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal())
      .catch((e: unknown) => e)) as CredentialProvisioningError;
    expect(error).toBeInstanceOf(CredentialProvisioningError);
    expect(error.kind).toBe(kind);
    const rendered = [error.message, inspect(error, { depth: 6 }), JSON.stringify(error)].join(' ');
    expect(rendered).not.toContain(KEY);
    expect(rendered).not.toContain('pk-test-fake-prov');
  });
});
