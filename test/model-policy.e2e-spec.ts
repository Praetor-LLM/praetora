import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type FakeGatewayAdapter, GATEWAY_ADAPTER } from '../src/gateway/index.js';
import { createTestApp } from './support/create-test-app.js';
import { seedTenancy, type SeededTenancy, limitedKeyHeaders } from './support/tenancy-fixtures.js';

interface ModelList {
  models: {
    id: string;
    defaultFor: string[];
    capabilities: string[];
    unsupportedParameters: string[];
    reasoningEfforts: string[];
    zeroRetentionExcluded: unknown;
  }[];
  catalogVersion: string;
}

const generate = (model?: string) => ({
  capability: 'text.generate',
  ...(model !== undefined && { model }),
  input: { messages: [{ role: 'user', content: 'Summarize this private text' }] },
});
const embed = (model?: string) => ({
  capability: 'text.embed',
  ...(model !== undefined && { model }),
  input: { texts: ['alpha', 'beta'] },
});

describe('Model catalog, policies and routing (e2e)', () => {
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  let gateway: FakeGatewayAdapter;

  const as = (key: string, customer?: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${key}`,
    ...(customer !== undefined && { 'x-customer-tenant-id': customer }),
    ...extra,
  });
  const http = () => request(app.getHttpServer());
  const invoke = (headers: Record<string, string>, body: object) =>
    http().post('/v1/ai/invoke').set(headers).send(body);
  const putPolicy = (headers: Record<string, string>, body: object) =>
    http().put('/v1/model-policy').set(headers).send(body);
  const addCredential = (customer: string | undefined, provider = 'openai') =>
    http()
      .post('/v1/credentials')
      .set(as(seeded.keys.full, customer))
      .send({ provider, apiKey: `sk-test-fake-${customer ?? 'product'}-0000` })
      .expect(201);
  // Asserts the request failed before any provider call.
  const expectNoGatewayCall = async (pending: Promise<unknown>) => {
    const before = gateway.calls.length;
    await pending;
    expect(gateway.calls.length).toBe(before);
  };

  beforeAll(async () => {
    ({ app } = await createTestApp());
    seeded = await seedTenancy(app);
    gateway = app.get<FakeGatewayAdapter>(GATEWAY_ADAPTER);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('discovery and defaults', () => {
    it('lists the platform catalog with platform defaults when no policy exists', async () => {
      const res = await http().get('/v1/models').set(as(seeded.keys.full, 'cust-a')).expect(200);
      const body = res.body as ModelList;
      expect(body.catalogVersion).toEqual(expect.any(String));
      expect(body.models.find((m) => m.id === 'openai/gpt-4o-mini')?.defaultFor).toEqual(['chat']);
      expect(body.models.find((m) => m.id === 'openai/text-embedding-3-small')?.defaultFor).toEqual(['embeddings']);
      expect(JSON.stringify(body)).not.toMatch(/portkey|@openai/i);
    });

    it('lists capabilities and unsupported parameters per model so clients can adapt', async () => {
      const res = await http().get('/v1/models').set(as(seeded.keys.full, 'cust-a')).expect(200);
      const models = (res.body as ModelList).models;
      const haiku = models.find((m) => m.id === 'anthropic/claude-haiku-5-5');
      expect(haiku?.capabilities).toContain('chat');
      expect(haiku?.unsupportedParameters).toEqual(['temperature']);
      expect(models.find((m) => m.id === 'openai/gpt-4o-mini')?.unsupportedParameters).toEqual([]);
      expect(haiku?.reasoningEfforts).toEqual(['low', 'medium', 'high']);
      expect(models.find((m) => m.id === 'openai/gpt-4o-mini')?.reasoningEfforts).toEqual([]);
      expect(haiku?.zeroRetentionExcluded).toBeNull();
    });

    it('requires model scopes', async () => {
      await http().get('/v1/models').expect(401);
      await http().get('/v1/models').set(limitedKeyHeaders(seeded)).expect(403);
    });
  });

  describe('credential binding', () => {
    it('fails with credential_unavailable before calling the provider when no credential exists', async () => {
      await expectNoGatewayCall(
        invoke(as(seeded.keys.full, 'cust-a'), generate())
          .expect(422)
          .then((res) => expect(res.body.error).toMatchObject({ code: 'ai_credential_unavailable', retryable: false })),
      );
    });

    it('routes to the default model with the caller’s own credential', async () => {
      await addCredential('cust-a');
      const res = await invoke(as(seeded.keys.full, 'cust-a'), generate()).expect(200);
      expect(res.body).toMatchObject({
        model: { id: 'openai/gpt-4o-mini', provider: 'openai' },
        output: { type: 'text' },
      });
      expect(gateway.calls.at(-1)!.route.credential.owner).toEqual({
        productTenantId: 'p1',
        customerTenantId: 'cust-a',
        resourceScope: null,
      });
      const embedded = await invoke(as(seeded.keys.full, 'cust-a'), embed()).expect(200);
      expect(embedded.body.model.id).toBe('openai/text-embedding-3-small');
      expect(embedded.body.output).toMatchObject({ type: 'embeddings', dimensions: 1536 });
    });

    it('uses the customer policy and credential for resource-scoped callers', async () => {
      const res = await invoke(
        as(seeded.keys.full, 'cust-a', { 'x-resource-type': 'collection', 'x-resource-id': 'c1' }),
        generate(),
      ).expect(200);
      expect(res.body.model.id).toBe('openai/gpt-4o-mini');
    });

    it('never uses another customer’s credential', async () => {
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(422));
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-a-child'), generate()).expect(422));
      await expectNoGatewayCall(invoke(as(seeded.keys.full), generate()).expect(422));
    });

    it('falls back to the product credential only when policy permits it', async () => {
      await addCredential(undefined);
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(422));

      await putPolicy(as(seeded.keys.full), { credentialFallback: 'product' }).expect(200);
      await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(200);
      expect(gateway.calls.at(-1)!.route.credential.owner.customerTenantId).toBeNull();
      // cust-a still uses its own credential.
      await invoke(as(seeded.keys.full, 'cust-a'), generate()).expect(200);
      expect(gateway.calls.at(-1)!.route.credential.owner.customerTenantId).toBe('cust-a');

      // A customer-level policy can opt out of the fallback.
      await putPolicy(as(seeded.keys.full, 'cust-b'), { credentialFallback: 'none' }).expect(200);
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(422));
      await putPolicy(as(seeded.keys.full, 'cust-b'), {}).expect(200);
      // Other products are unaffected by p1's policy.
      await expectNoGatewayCall(invoke(as(seeded.keys.otherProduct, 'cust-x'), generate()).expect(422));
    });

    it('shares only the listed providers, and lets a customer narrow the list but not widen it', async () => {
      const effective = async (customer: string) =>
        (
          (await http().get('/v1/model-policy').set(as(seeded.keys.full, customer)).expect(200)).body as {
            effective: { credentialFallback: string; fallbackProviders: string[] };
          }
        ).effective;
      // The product has an OpenAI key but shares Brave only: cust-b still needs its own model key.
      const shared = { credentialFallback: 'product', fallbackProviders: ['brave'] };
      await putPolicy(as(seeded.keys.full), shared).expect(200);
      expect(await effective('cust-b')).toMatchObject(shared);
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(422));
      const widened = await putPolicy(as(seeded.keys.full, 'cust-b'), { fallbackProviders: ['openai'] }).expect(400);
      expect(JSON.stringify(widened.body)).toContain('fallbackProviders.0');

      // Narrowed by the customer, and by the product after the customer's policy was saved.
      await putPolicy(as(seeded.keys.full), { ...shared, fallbackProviders: ['openai', 'brave'] }).expect(200);
      await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(200);
      await putPolicy(as(seeded.keys.full, 'cust-b'), { fallbackProviders: ['openai'] }).expect(200);
      expect((await effective('cust-b')).fallbackProviders).toEqual(['openai']);
      await putPolicy(as(seeded.keys.full), shared).expect(200);
      expect((await effective('cust-b')).fallbackProviders).toEqual([]);
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(422));

      await putPolicy(as(seeded.keys.full), { ...shared, fallbackProviders: ['nope'] }).expect(400);
      await putPolicy(as(seeded.keys.full, 'cust-b'), {}).expect(200);
      // Without a list every provider is shared.
      await putPolicy(as(seeded.keys.full), { credentialFallback: 'product' }).expect(200);
      expect((await effective('cust-b')).fallbackProviders).toContain('openai');
    });

    it('lets only the product policy enable personal data mode (ADR 0027)', async () => {
      const rejected = await putPolicy(as(seeded.keys.full, 'cust-a'), { personalDataMode: true }).expect(400);
      expect(JSON.stringify((rejected.body as { error: { details: unknown } }).error.details)).toContain(
        'personalDataMode',
      );
      const product = await putPolicy(as(seeded.keys.full), { personalDataMode: true }).expect(200);
      expect((product.body as { effective: { personalDataMode: boolean } }).effective.personalDataMode).toBe(true);
      // A customer inherits the product setting; it cannot set its own.
      const customer = await http().get('/v1/model-policy').set(as(seeded.keys.full, 'cust-a')).expect(200);
      expect((customer.body as { effective: { personalDataMode: boolean } }).effective.personalDataMode).toBe(true);
      // Omitting the field turns it off again.
      await putPolicy(as(seeded.keys.full), {}).expect(200);
      const off = await http().get('/v1/model-policy').set(as(seeded.keys.full)).expect(200);
      expect((off.body as { effective: { personalDataMode: boolean } }).effective.personalDataMode).toBe(false);
    });

    it('does not let a customer policy opt in to the product credential', async () => {
      // The product has a credential but has not enabled the fallback.
      await putPolicy(as(seeded.keys.full), { credentialFallback: 'none' }).expect(200);
      const rejected = await putPolicy(as(seeded.keys.full, 'cust-b'), { credentialFallback: 'product' }).expect(400);
      expect(JSON.stringify((rejected.body as { error: { details: unknown } }).error.details)).toContain(
        'credentialFallback',
      );
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(422));

      // An unset product policy means 'none' as well.
      await putPolicy(as(seeded.keys.full), {}).expect(200);
      await putPolicy(as(seeded.keys.full, 'cust-b'), { credentialFallback: 'product' }).expect(400);

      // Once the product enables it, a customer may keep it or opt out, never exceed it.
      await putPolicy(as(seeded.keys.full), { credentialFallback: 'product' }).expect(200);
      await putPolicy(as(seeded.keys.full, 'cust-b'), { credentialFallback: 'product' }).expect(200);
      await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(200);
      await putPolicy(as(seeded.keys.full, 'cust-b'), {}).expect(200);
    });

    it('treats a disabled credential as unavailable', async () => {
      const list = await http().get('/v1/credentials').set(as(seeded.keys.full, 'cust-a')).expect(200);
      const id = (list.body as { credentials: { id: string }[] }).credentials[0]!.id;
      await http().post(`/v1/credentials/${id}/disable`).set(as(seeded.keys.full, 'cust-a')).expect(200);
      // Fallback to the product credential is on for p1, so disable it there too for this check.
      await putPolicy(as(seeded.keys.full, 'cust-a'), { credentialFallback: 'none' }).expect(200);
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-a'), generate()).expect(422));
      await putPolicy(as(seeded.keys.full, 'cust-a'), {}).expect(200);
      await http().post(`/v1/credentials/${id}/enable`).set(as(seeded.keys.full, 'cust-a')).expect(200);
    });
  });

  describe('model selection', () => {
    it('rejects unknown models and model/capability mismatches before the provider call', async () => {
      for (const body of [
        generate('openai/gpt-9'),
        generate('openai/text-embedding-3-small'),
        embed('openai/gpt-4o'),
      ]) {
        await expectNoGatewayCall(
          invoke(as(seeded.keys.full, 'cust-a'), body)
            .expect(400)
            .then((res) => expect(res.body.error.code).toBe('ai_validation')),
        );
      }
    });

    it('enforces the product allowlist server-side and never swaps a requested model', async () => {
      await putPolicy(as(seeded.keys.full), {
        allowedModels: ['openai/gpt-4o-mini', 'openai/text-embedding-3-small'],
        credentialFallback: 'product',
      }).expect(200);
      await expectNoGatewayCall(
        invoke(as(seeded.keys.full, 'cust-a'), generate('openai/gpt-4o'))
          .expect(403)
          .then((res) => expect(res.body.error.code).toBe('ai_policy_denied')),
      );
      const listed = await http().get('/v1/models').set(as(seeded.keys.full, 'cust-a')).expect(200);
      expect((listed.body as ModelList).models.map((m) => m.id).sort()).toEqual([
        'openai/gpt-4o-mini',
        'openai/text-embedding-3-small',
      ]);
      await invoke(as(seeded.keys.full, 'cust-a'), generate('openai/gpt-4o-mini')).expect(200);
    });

    it('lets a customer policy narrow but not widen the product allowlist', async () => {
      const widen = await putPolicy(as(seeded.keys.full, 'cust-a'), { allowedModels: ['openai/gpt-4o'] }).expect(400);
      expect(widen.body.error).toMatchObject({
        code: 'invalid_model_policy',
        details: [{ path: 'allowedModels.0', message: 'not allowed by the product policy' }],
      });
      await putPolicy(as(seeded.keys.full, 'cust-a'), { allowedModels: ['openai/gpt-4o-mini'] }).expect(200);
      await expectNoGatewayCall(
        invoke(as(seeded.keys.full, 'cust-a'), embed())
          .expect(403)
          .then((res) => expect(res.body.error.message).toMatch(/default model/)),
      );
      // cust-b is unaffected by cust-a's policy.
      await invoke(as(seeded.keys.full, 'cust-b'), embed()).expect(200);
      await putPolicy(as(seeded.keys.full, 'cust-a'), {}).expect(200);
    });

    it('lets product and customer defaults change the routed model', async () => {
      await putPolicy(as(seeded.keys.full), {
        allowedModels: null,
        defaultModels: { chat: 'openai/gpt-4o' },
        credentialFallback: 'product',
      }).expect(200);
      expect((await invoke(as(seeded.keys.full, 'cust-a'), generate()).expect(200)).body.model.id).toBe(
        'openai/gpt-4o',
      );

      await putPolicy(as(seeded.keys.full, 'cust-a'), { defaultModels: { chat: 'anthropic/claude-haiku-5-5' } }).expect(
        200,
      );
      // cust-a has no Anthropic credential and the product has none either.
      await expectNoGatewayCall(invoke(as(seeded.keys.full, 'cust-a'), generate()).expect(422));
      await addCredential('cust-a', 'anthropic');
      expect((await invoke(as(seeded.keys.full, 'cust-a'), generate()).expect(200)).body.model.id).toBe(
        'anthropic/claude-haiku-5-5',
      );

      const view = await http().get('/v1/model-policy').set(as(seeded.keys.full, 'cust-a')).expect(200);
      expect(view.body).toMatchObject({
        level: 'customer',
        policy: { defaultModels: { chat: 'anthropic/claude-haiku-5-5' } },
        effective: {
          defaults: {
            chat: { modelId: 'anthropic/claude-haiku-5-5', source: 'customer' },
            embeddings: { modelId: 'openai/text-embedding-3-small', source: 'platform' },
          },
          credentialFallback: 'product',
        },
      });
    });

    it('validates policies and requires models:manage', async () => {
      const res = await putPolicy(as(seeded.keys.full), {
        allowedModels: ['openai/gpt-9'],
        defaultModels: { chat: 'openai/text-embedding-3-small', vision: 'openai/gpt-4o' },
      }).expect(400);
      const details = (res.body as { error: { details: { path: string }[] } }).error.details;
      expect(details.map((d) => d.path).sort()).toEqual([
        'allowedModels.0',
        'defaultModels.chat',
        'defaultModels.vision',
      ]);
      await putPolicy(as(seeded.keys.full), { allowedModels: ['@openai-prod/gpt-4o'] }).expect(400);
      await putPolicy(limitedKeyHeaders(seeded), {}).expect(403);
      const scoped = await putPolicy(
        as(seeded.keys.full, 'cust-a', { 'x-resource-type': 'collection', 'x-resource-id': 'c1' }),
        {},
      ).expect(400);
      expect(scoped.body.error.code).toBe('model_policy_scope_not_supported');
    });
  });
});
