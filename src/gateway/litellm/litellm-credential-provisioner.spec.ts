import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startLiteLlmStub, type LiteLlmStub, type RecordedRequest } from '../../../test/support/litellm-stub-server.js';
import { Secret } from '../../config/index.js';
import { CredentialProvisioningError } from '../credential-provisioner.js';
import { LiteLlmAdminClient } from './litellm-admin-client.js';
import { LiteLlmCredentialProvisioner, liteLlmReference } from './litellm-credential-provisioner.js';

const ID = '11111111-2222-4333-8444-555555555555';
const REF = `cred-${ID}`;
const KEY = 'sk-test-fake-0000';
const ADMIN_KEY = 'sk-litellm-test-fake-admin-0000';

let stub: LiteLlmStub;
const provisioner = () =>
  new LiteLlmCredentialProvisioner(
    new LiteLlmAdminClient({ baseUrl: stub.baseUrl, apiKey: new Secret(ADMIN_KEY), baseBackoffMs: 1, maxBackoffMs: 2 }),
  );
const signal = () => new AbortController().signal;
const calls = () => stub.requests.map((r) => `${r.method} ${r.url}`);
const MODEL_INFO = `GET /v1/model/info?litellm_model_id=${REF}`;

type Route = (req: RecordedRequest) => { status: number; body?: unknown } | undefined;
// Default: everything succeeds, the model does not exist yet, the masked key is LiteLLM's form.
function routes(...handlers: Route[]) {
  stub.adminHandler = (req) => {
    for (const h of handlers) {
      const answer = h(req);
      if (answer !== undefined) return answer;
    }
    if (req.url.startsWith('/v1/model/info')) {
      return { status: 400, body: { error: { message: `Model id = ${REF} not found on litellm proxy` } } };
    }
    if (req.method === 'GET') {
      return { status: 200, body: { credential_name: REF, credential_values: { api_key: 'sk****00' } } };
    }
    return { status: 200, body: { success: true } };
  };
}
const on =
  (method: string, url: string, status: number, body: unknown = { error: { message: `echo ${KEY}` } }): Route =>
  (req) =>
    req.method === method && req.url === url ? { status, body } : undefined;
const modelExists = on('GET', `/v1/model/info?litellm_model_id=${REF}`, 200, { data: [{ model_name: `${REF}/*` }] });

beforeAll(async () => {
  stub = await startLiteLlmStub();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => {
  stub.requests.length = 0;
  routes();
});

describe('LiteLlmCredentialProvisioner', () => {
  it('derives every LiteLLM name from the opaque credential ID only', () => {
    expect(liteLlmReference(ID)).toBe(REF);
  });

  it('provisions credential → wildcard model and returns the reference and LiteLLM key hint', async () => {
    const result = await provisioner().provision(
      { credentialId: ID, provider: 'google', key: new Secret(KEY) },
      signal(),
    );
    expect(result).toEqual({ gatewayReference: REF, keyHint: '00' });
    expect(calls()).toEqual(['POST /credentials', MODEL_INFO, 'POST /model/new', `GET /credentials/by_name/${REF}`]);
    expect(stub.requests[0]!.body).toEqual({
      credential_name: REF,
      credential_values: { api_key: KEY },
      credential_info: { custom_llm_provider: 'gemini' },
    });
    expect(stub.requests[2]!.body).toEqual({
      model_name: `${REF}/*`,
      litellm_params: { model: 'gemini/*', litellm_credential_name: REF, max_retries: 0 },
      model_info: { id: REF },
    });
    for (const r of stub.requests) expect(r.headers.authorization).toBe(`Bearer ${ADMIN_KEY}`);
  });

  it.each([
    ['openai', 'openai'],
    ['anthropic', 'anthropic'],
    ['google', 'gemini'],
    ['mistral', 'mistral'],
  ] as const)('maps platform provider %s to LiteLLM provider %s', async (provider, liteLlm) => {
    await provisioner().provision({ credentialId: ID, provider, key: new Secret(KEY) }, signal());
    expect((stub.requests[2]!.body as { litellm_params: { model: string } }).litellm_params.model).toBe(`${liteLlm}/*`);
  });

  it('completes a partial provisioning on retry, re-applying the submitted key', async () => {
    routes(on('POST', '/credentials', 409), modelExists);
    const result = await provisioner().provision(
      { credentialId: ID, provider: 'openai', key: new Secret(KEY) },
      signal(),
    );
    expect(result.gatewayReference).toBe(REF);
    expect(calls()).toEqual([
      'POST /credentials',
      `PATCH /credentials/${REF}`,
      MODEL_INFO,
      `GET /credentials/by_name/${REF}`,
    ]);
    expect(stub.requests[1]!.body).toEqual({ credential_info: {}, credential_values: { api_key: KEY } });
  });

  it('fails when the model cannot be created', async () => {
    routes(on('POST', '/model/new', 500));
    await expect(
      provisioner().provision({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal()),
    ).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('rotates by patching the credential; the reference stays stable', async () => {
    const result = await provisioner().rotate({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal());
    expect(result).toEqual({ keyHint: '00' });
    expect(stub.requests[0]).toMatchObject({
      method: 'PATCH',
      url: `/credentials/${REF}`,
      body: { credential_values: { api_key: KEY } },
    });
  });

  it.each([
    ['a 500 on read', on('GET', `/credentials/by_name/${REF}`, 500)],
    [
      'an unexpected mask',
      on('GET', `/credentials/by_name/${REF}`, 200, { credential_name: REF, credential_values: { api_key: '****' } }),
    ],
    ['no key value', on('GET', `/credentials/by_name/${REF}`, 200, { credential_name: REF })],
  ])('still succeeds without a hint after %s', async (_label, route) => {
    routes(route);
    expect(
      await provisioner().rotate({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal()),
    ).toEqual({
      keyHint: undefined,
    });
  });

  it('deprovisions model then credential', async () => {
    routes(modelExists);
    await provisioner().deprovision({ credentialId: ID, provider: 'openai' }, signal());
    expect(calls()).toEqual([MODEL_INFO, 'POST /model/delete', `DELETE /credentials/${REF}`]);
    expect(stub.requests[1]!.body).toEqual({ id: REF });
  });

  it('treats a missing model and credential as already deprovisioned', async () => {
    routes(on('DELETE', `/credentials/${REF}`, 404));
    await provisioner().deprovision({ credentialId: ID, provider: 'openai' }, signal());
    expect(calls()).toEqual([MODEL_INFO, `DELETE /credentials/${REF}`]);
  });

  it('retries HTTP 429 with bounded backoff', async () => {
    let patches = 0;
    stub.adminHandler = (req) =>
      req.method === 'PATCH' && ++patches < 3 ? { status: 429 } : { status: 200, body: { success: true } };
    await provisioner().rotate({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal());
    expect(calls().filter((c) => c.startsWith('PATCH'))).toHaveLength(3);
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [429, 'rate_limited'],
    [503, 'unavailable'],
    [422, 'rejected'],
    [404, 'rejected'],
  ] as const)('translates HTTP %i into a %s provisioning error without leaking keys', async (status, kind) => {
    routes(on('PATCH', `/credentials/${REF}`, status));
    const error = (await provisioner()
      .rotate({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal())
      .catch((e: unknown) => e)) as CredentialProvisioningError;
    expect(error).toBeInstanceOf(CredentialProvisioningError);
    expect(error.kind).toBe(kind);
    const rendered = [error.message, inspect(error, { depth: 6 }), JSON.stringify(error)].join(' ');
    expect(rendered).not.toContain(KEY);
    expect(rendered).not.toContain(ADMIN_KEY);
  });

  it('treats a malformed model lookup as a provisioning error', async () => {
    routes(on('GET', `/v1/model/info?litellm_model_id=${REF}`, 200, { nope: true }));
    await expect(
      provisioner().provision({ credentialId: ID, provider: 'openai', key: new Secret(KEY) }, signal()),
    ).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('encodes names in paths', async () => {
    const client = new LiteLlmAdminClient({ baseUrl: stub.baseUrl, apiKey: new Secret(ADMIN_KEY) });
    await client.deleteCredential('a/b c', signal());
    expect(calls()).toEqual(['DELETE /credentials/a%2Fb%20c']);
  });
});

describe('LiteLlmCredentialProvisioner search tools (ADR 0032)', () => {
  const tool = { search_tool_id: 'tool-1', search_tool_name: REF, litellm_params: { api_key: 'sk****00' } };
  const other = { ...tool, search_tool_id: 'tool-2', search_tool_name: 'cred-other' };
  const listed = (...tools: object[]) => on('GET', '/search_tools/list', 200, { search_tools: tools });
  const definition = {
    search_tool: {
      search_tool_name: REF,
      litellm_params: { search_provider: 'brave', api_key: KEY, max_retries: 0 },
    },
  };
  const input = { credentialId: ID, provider: 'brave', key: new Secret(KEY) } as const;

  it('supports every provider', () => {
    expect(provisioner().supports()).toBe(true);
  });

  it('creates one search tool and never touches credentials or models', async () => {
    routes(listed(other));
    expect(await provisioner().provision(input, signal())).toMatchObject({ gatewayReference: REF });
    expect(calls()).toEqual(['GET /search_tools/list', 'POST /search_tools', 'GET /search_tools/list']);
    expect(stub.requests[1]!.body).toEqual(definition);
  });

  it('replaces an existing tool on a repeated create and on rotation', async () => {
    routes(listed(other, tool));
    expect(await provisioner().provision(input, signal())).toEqual({ gatewayReference: REF, keyHint: '00' });
    expect(calls()[1]).toBe('PUT /search_tools/tool-1');
    expect(stub.requests[1]!.body).toEqual(definition);
    stub.requests.length = 0;
    await provisioner().rotate({ credentialId: ID, provider: 'brave', key: new Secret(KEY) }, signal());
    expect(calls()).toContain('PUT /search_tools/tool-1');
  });

  it('deletes only its own tool, and tolerates one that is already gone', async () => {
    routes(listed(other, tool));
    await provisioner().deprovision({ credentialId: ID, provider: 'brave' }, signal());
    expect(calls()).toEqual(['GET /search_tools/list', 'DELETE /search_tools/tool-1']);
    stub.requests.length = 0;
    routes(listed(other));
    await provisioner().deprovision({ credentialId: ID, provider: 'brave' }, signal());
    expect(calls()).toEqual(['GET /search_tools/list']);
  });

  it('does not leak the key from an error', async () => {
    routes(listed(), on('POST', '/search_tools', 400));
    const err = await provisioner()
      .provision(input, signal())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialProvisioningError);
    expect(inspect(err, { depth: 8 })).not.toContain(KEY);
  });
});
