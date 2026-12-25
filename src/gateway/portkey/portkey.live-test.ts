import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { AiError, type GatewayRoute } from '../../ai/contracts/index.js';
import { Secret } from '../../config/index.js';
import { type GatewayInvocation } from '../gateway-adapter.js';
import { PortkeyAdminClient, PortkeyAdminError } from './portkey-admin-client.js';
import { PortkeyGatewayAdapter } from './portkey-gateway-adapter.js';

// Opt-in live tests against managed Portkey (docs/portkey-adapter.md#live-tests). They spend a
// few tokens and create, then delete, resources prefixed "praetor-live-". Run with
// `pnpm test:live` and PORTKEY_LIVE=1. Values are never printed.
const env = process.env;
const enabled = env.PORTKEY_LIVE === '1';
const required = [
  'PORTKEY_LIVE_WORKSPACE_ID',
  'PORTKEY_LIVE_PROVISIONING_API_KEY',
  'PORTKEY_LIVE_INFERENCE_API_KEY',
  'PORTKEY_LIVE_PROVIDER_KEY',
] as const;
if (enabled) {
  const missing = required.filter((name) => (env[name] ?? '') === '');
  if (missing.length > 0) throw new Error(`PORTKEY_LIVE=1 but these variables are unset: ${missing.join(', ')}`);
}

const baseUrl = (env.PORTKEY_LIVE_BASE_URL ?? 'https://api.portkey.ai/v1').replace(/\/+$/, '');
const workspaceId = env.PORTKEY_LIVE_WORKSPACE_ID ?? '';
const aiProviderId = env.PORTKEY_LIVE_AI_PROVIDER ?? 'openai';
const modelId = env.PORTKEY_LIVE_MODEL ?? 'openai/gpt-4o-mini';
const secret = (name: string) => new Secret(env[name] ?? '');

const provisioning = new PortkeyAdminClient({
  baseUrl,
  workspaceId,
  apiKey: secret('PORTKEY_LIVE_PROVISIONING_API_KEY'),
});
const adapter = new PortkeyGatewayAdapter({
  baseUrl,
  inferenceApiKey: secret('PORTKEY_LIVE_INFERENCE_API_KEY'),
  requestTimeoutMs: 60_000,
});

const created: string[] = [];
const signal = () => AbortSignal.timeout(60_000);

async function provision(key: Secret): Promise<string> {
  const slug = `praetor-live-${randomBytes(4).toString('hex')}`;
  await provisioning.createIntegration({ slug, name: slug, aiProviderId, key }, signal());
  created.push(slug);
  await provisioning.enableForWorkspace(slug, signal());
  await provisioning.createProvider({ slug, name: slug, integrationSlug: slug }, signal());
  return slug;
}

async function deprovision(slug: string): Promise<void> {
  await provisioning.deleteProvider(slug, signal()).catch(ignoreNotFound);
  await provisioning.deleteIntegration(slug, signal()).catch(ignoreNotFound);
  created.splice(created.indexOf(slug), 1);
}

function ignoreNotFound(err: unknown): void {
  if (!(err instanceof PortkeyAdminError && err.kind === 'not_found')) throw err;
}

function chat(slug: string, maxOutputTokens = 5): Promise<unknown> {
  const route: GatewayRoute = {
    model: { id: modelId, provider: aiProviderId, capabilities: ['chat'], status: 'active', limits: {} },
    credential: {
      credentialId: slug,
      mode: 'customer_byok',
      owner: { productTenantId: 'live-test', customerTenantId: null, resourceScope: null },
      gatewayReference: slug,
    },
  };
  const invocation: GatewayInvocation = {
    route,
    request: {
      operation: 'chat',
      input: { messages: [{ role: 'user', content: 'Reply with the word ok.' }], maxOutputTokens },
    },
    responseFormat: undefined,
    attemptNumber: 1,
    metadata: {
      requestId: crypto.randomUUID(),
      correlationId: 'live-test',
      productTenantId: 'live-test',
      customerTenantId: null,
      capability: 'text.generate@1',
      environment: 'live-test',
    },
  };
  return adapter.invoke(invocation, signal());
}

describe.skipIf(!enabled)('Portkey live (opt-in)', () => {
  afterAll(async () => {
    for (const slug of [...created]) await deprovision(slug).catch(() => undefined);
  });

  it('refuses admin operations with the completion-only inference key', async () => {
    const withInferenceKey = new PortkeyAdminClient({
      baseUrl,
      workspaceId,
      apiKey: secret('PORTKEY_LIVE_INFERENCE_API_KEY'),
    });
    const slug = `praetor-live-${randomBytes(4).toString('hex')}`;
    const error = await withInferenceKey
      .createIntegration({ slug, name: slug, aiProviderId, key: new Secret('sk-invalid-live-test') }, signal())
      .then(
        () => {
          created.push(slug);
          return undefined;
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(PortkeyAdminError);
    expect((error as PortkeyAdminError).kind).toBe('unauthorized');
  });

  it('runs the BYOK lifecycle with the workspace provisioning key and makes one inference call', async () => {
    const slug = await provision(secret('PORTKEY_LIVE_PROVIDER_KEY'));
    const summary = await provisioning.getIntegration(slug, signal());
    expect(summary.slug).toBe(slug);
    expect(JSON.stringify(summary)).not.toContain(env.PORTKEY_LIVE_PROVIDER_KEY);

    const result = (await chat(slug)) as { output: { type: string }; usage: { source: string } };
    expect(result.output.type).toBe('text');
    expect(result.usage.source).toBe('provider_reported');

    await deprovision(slug);
  });

  it('maps a provider key the provider rejects to invalid_credential', async () => {
    const slug = await provision(new Secret('sk-invalid-live-test-0000'));
    const error = await chat(slug).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiError);
    expect((error as AiError).code).toBe('invalid_credential');
    await deprovision(slug);
  });

  it.skipIf((env.PORTKEY_LIVE_PROVIDER_KEY_ROTATED ?? '') === '')(
    'completes in-flight requests while the integration key is rotated',
    async () => {
      const slug = await provision(secret('PORTKEY_LIVE_PROVIDER_KEY'));
      const inFlight = Array.from({ length: 3 }, () =>
        chat(slug, 64).then(
          () => 'ok',
          (e: unknown) => e,
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      await provisioning.rotateIntegrationKey(slug, secret('PORTKEY_LIVE_PROVIDER_KEY_ROTATED'), signal());
      const outcomes = await Promise.all(inFlight);
      expect(outcomes.map((o) => (o === 'ok' ? 'ok' : (o as AiError).code))).toEqual(['ok', 'ok', 'ok']);

      const after = (await chat(slug)) as { output: { type: string } };
      expect(after.output.type).toBe('text');
      await deprovision(slug);
    },
  );
});
