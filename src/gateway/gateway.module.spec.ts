import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { FakeCredentialProvisioner } from './fake/fake-credential-provisioner.js';
import { FakeGatewayAdapter } from './fake/fake-gateway-adapter.js';
import { FakeSearchAdapter } from './fake/fake-search-adapter.js';
import { createCredentialProvisioner, createGatewayAdapter, createSearchAdapter } from './gateway.module.js';
import { LiteLlmCredentialProvisioner } from './litellm/litellm-credential-provisioner.js';
import { LiteLlmGatewayAdapter } from './litellm/litellm-gateway-adapter.js';
import { LiteLlmSearchAdapter } from './litellm/litellm-search-adapter.js';
import { PortkeyCredentialProvisioner } from './portkey/portkey-credential-provisioner.js';
import { PortkeyGatewayAdapter } from './portkey/portkey-gateway-adapter.js';

const DB = { DATABASE_URL: 'postgres://u:p@localhost:5432/db' };
const PORTKEY = {
  AI_GATEWAY: 'portkey',
  PORTKEY_INFERENCE_API_KEY: 'pk-test-fake-0000',
  PORTKEY_PROVISIONING_API_KEY: 'pk-test-fake-prov-0000',
  PORTKEY_WORKSPACE_ID: 'ws-test-1234',
};
const LITELLM = {
  AI_GATEWAY: 'litellm',
  LITELLM_BASE_URL: 'http://127.0.0.1:4000',
  LITELLM_INFERENCE_API_KEY: 'sk-litellm-test-fake-0000',
  LITELLM_PROVISIONING_API_KEY: 'sk-litellm-test-fake-admin-0000',
};

describe('GatewayModule factories', () => {
  it('binds the fakes when no gateway is configured outside production', () => {
    const config = loadConfig({ ...DB });
    expect(createGatewayAdapter(config)).toBeInstanceOf(FakeGatewayAdapter);
    expect(createCredentialProvisioner(config)).toBeInstanceOf(FakeCredentialProvisioner);
    expect(createSearchAdapter(config)).toBeInstanceOf(FakeSearchAdapter);
  });

  it.each(['development', 'test'])('records fake calls only in tests (%s)', async (nodeEnv) => {
    const config = loadConfig({ ...DB, NODE_ENV: nodeEnv });
    const gateway = createGatewayAdapter(config) as FakeGatewayAdapter;
    const search = createSearchAdapter(config) as FakeSearchAdapter;
    const signal = AbortSignal.abort(new Error('cancelled'));
    await expect(gateway.invoke({} as Parameters<typeof gateway.invoke>[0], signal)).rejects.toThrow('cancelled');
    await expect(search.search({} as Parameters<typeof search.search>[0], signal)).rejects.toThrow('cancelled');
    expect(gateway.calls).toHaveLength(nodeEnv === 'test' ? 1 : 0);
    expect(search.calls).toHaveLength(nodeEnv === 'test' ? 1 : 0);
  });

  it('binds Portkey for AI_GATEWAY=portkey (unchanged)', () => {
    const config = loadConfig({ ...DB, ...PORTKEY });
    expect(createGatewayAdapter(config)).toBeInstanceOf(PortkeyGatewayAdapter);
    expect(createGatewayAdapter(config).id).toBe('portkey');
    expect(createCredentialProvisioner(config)).toBeInstanceOf(PortkeyCredentialProvisioner);
    // No verified search API: unsupported rather than guessed (ADR 0032).
    expect(createSearchAdapter(config).supported).toBe(false);
    expect(createCredentialProvisioner(config).supports('brave')).toBe(false);
    expect(createCredentialProvisioner(config).supports('openai')).toBe(true);
  });

  it('binds LiteLLM for AI_GATEWAY=litellm without exposing its keys', () => {
    const config = loadConfig({ ...DB, ...LITELLM });
    const adapter = createGatewayAdapter(config);
    const provisioner = createCredentialProvisioner(config);
    expect(adapter).toBeInstanceOf(LiteLlmGatewayAdapter);
    expect(adapter.id).toBe('litellm');
    expect(provisioner).toBeInstanceOf(LiteLlmCredentialProvisioner);
    const search = createSearchAdapter(config);
    expect(search).toBeInstanceOf(LiteLlmSearchAdapter);
    for (const object of [adapter, provisioner, search]) {
      const rendered = [JSON.stringify(object), inspect(object, { depth: 6 })].join(' ');
      expect(rendered).not.toContain(LITELLM.LITELLM_INFERENCE_API_KEY);
      expect(rendered).not.toContain(LITELLM.LITELLM_PROVISIONING_API_KEY);
    }
  });
});
