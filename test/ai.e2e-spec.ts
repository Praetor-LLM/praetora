import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type FakeGatewayAdapter, GATEWAY_ADAPTER } from '../src/gateway/index.js';
import { createTestApp } from './support/create-test-app.js';
import { seedTenancy, type SeededTenancy, limitedKeyHeaders } from './support/tenancy-fixtures.js';

const MODEL = 'openai/gpt-4o-mini';

describe('AI contracts over HTTP (e2e)', () => {
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  let gateway: FakeGatewayAdapter;
  const auth = (key: string) => ({ authorization: `Bearer ${key}`, 'x-customer-tenant-id': 'cust-a' });

  beforeAll(async () => {
    ({ app } = await createTestApp());
    seeded = await seedTenancy(app);
    gateway = app.get<FakeGatewayAdapter>(GATEWAY_ADAPTER);
    await request(app.getHttpServer())
      .post('/v1/credentials')
      .set(auth(seeded.keys.full))
      .send({ provider: 'openai', apiKey: 'sk-test-fake-0000' })
      .expect(201);
  });

  beforeEach(() => gateway.reset());

  afterAll(async () => {
    await app.close();
  });

  describe('GET /v1/capabilities', () => {
    it('lists versioned capabilities for an authenticated product', async () => {
      const res = await request(app.getHttpServer()).get('/v1/capabilities').set(auth(seeded.keys.full)).expect(200);
      expect(res.body.capabilities).toEqual([
        expect.objectContaining({ id: 'text.embed', version: 1, status: 'ga', operation: 'embedding' }),
        expect.objectContaining({ id: 'text.generate', version: 1, status: 'ga', supportsStructuredOutput: true }),
        expect.objectContaining({ id: 'web.answer', operation: 'answer', endpoint: '/v1/web/answer' }),
        expect.objectContaining({ id: 'web.fetch', operation: 'fetch', endpoint: '/v1/web/fetch' }),
        expect.objectContaining({ id: 'web.search', operation: 'search', endpoint: '/v1/web/search' }),
      ]);
    });

    it('requires authentication and the ai:invoke scope', async () => {
      await request(app.getHttpServer()).get('/v1/capabilities').expect(401);
      const res = await request(app.getHttpServer()).get('/v1/capabilities').set(limitedKeyHeaders(seeded)).expect(403);
      expect(res.body.error.code).toBe('insufficient_scope');
    });
  });

  describe('POST /v1/ai/invoke', () => {
    // Error cases name the model so platform fallbacks do not rescue the request.
    const body = (model?: string) => ({
      capability: 'text.generate',
      ...(model !== undefined && { model }),
      input: { messages: [{ role: 'user', content: 'Summarize this private text' }] },
    });

    it('returns a normalized response with trusted attribution', async () => {
      const res = await request(app.getHttpServer())
        .post('/v1/ai/invoke')
        .set({ ...auth(seeded.keys.full), 'x-request-id': 'corr-e2e' })
        .send(body())
        .expect(200);
      expect(res.body).toMatchObject({
        correlationId: 'corr-e2e',
        capability: { id: 'text.generate', version: 1 },
        model: { id: MODEL, provider: 'openai' },
        output: { type: 'text' },
        usage: { source: 'provider_reported', totalTokens: expect.any(Number) },
      });
      expect(gateway.calls.at(-1)!.metadata).toMatchObject({ productTenantId: 'p1', customerTenantId: 'cust-a' });
      expect(JSON.stringify(res.body)).not.toContain('opaque-gateway-ref');
    });

    it('rejects unauthenticated calls before any AI work', async () => {
      const calls = gateway.calls.length;
      await request(app.getHttpServer()).post('/v1/ai/invoke').send(body()).expect(401);
      expect(gateway.calls.length).toBe(calls);
    });

    it('rejects identity spoofing in the body', async () => {
      const res = await request(app.getHttpServer())
        .post('/v1/ai/invoke')
        .set(auth(seeded.keys.full))
        .send({ ...body(), productTenantId: 'p2' })
        .expect(400);
      expect(res.body.error.code).toBe('ai_validation');
    });

    it.each([
      ['rate_limited', 429, true],
      ['provider_transient', 502, true],
      ['provider_permanent', 502, false],
      // Last: the control plane then marks the credential invalid from the usage ledger.
      ['invalid_credential', 422, false],
    ] as const)('maps gateway %s to HTTP %i with a stable code', async (code, status, retryable) => {
      gateway.failNext(MODEL, code, { times: 5, ...(code === 'rate_limited' && { retryAfterMs: 1000 }) });
      const res = await request(app.getHttpServer())
        .post('/v1/ai/invoke')
        .set(auth(seeded.keys.full))
        .send(body(MODEL))
        .expect(status);
      expect(res.body.error).toMatchObject({ code: `ai_${code}`, retryable, correlationId: expect.any(String) });
      if (code === 'rate_limited') {
        expect(res.body.error.retryAfterMs).toBe(1000);
        expect(res.headers['retry-after']).toBe('1');
      }
      if (code === 'invalid_credential') expect(res.body.error.message).toMatch(/update the provider key/);
    });
  });
});
