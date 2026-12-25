import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PII_DETECTOR } from '../src/data-plane/index.js';
import { type FakeGatewayAdapter, GATEWAY_ADAPTER } from '../src/gateway/index.js';
import { createTestApp } from './support/create-test-app.js';
import { FakePiiDetector } from './support/fake-pii-detector.js';
import { settle } from './support/settle.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

// PII redaction before the gateway over HTTP (ADR 0029), with a fake detector in place of the
// sidecar. Synthetic values only.
const NAME = 'Maria Fakename';
const EMAIL = 'anna.fake@example.com';
const RAW = [NAME, EMAIL];
const leaks = (value: unknown) => RAW.filter((raw) => JSON.stringify(value).includes(raw));

describe('PII redaction (e2e)', () => {
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  let gateway: FakeGatewayAdapter;
  const detector = new FakePiiDetector();

  const as = (key: string, customer?: string) => ({
    authorization: `Bearer ${key}`,
    ...(customer !== undefined && { 'x-customer-tenant-id': customer }),
  });
  const http = () => request(app.getHttpServer());
  const body = (redaction: object | undefined = {}) => ({
    capability: 'text.generate',
    input: { messages: [{ role: 'user', content: `Is ${NAME} (${EMAIL}) eligible?` }] },
    ...(redaction !== undefined && { redaction }),
  });

  beforeAll(async () => {
    ({ app } = await createTestApp({ overrides: [{ token: PII_DETECTOR, value: detector }] }));
    seeded = await seedTenancy(app);
    gateway = app.get<FakeGatewayAdapter>(GATEWAY_ADAPTER);
    for (const [key, customer] of [
      [seeded.keys.full, 'cust-a'],
      [seeded.keys.otherProduct, 'cust-x'],
    ] as const) {
      await http()
        .post('/v1/credentials')
        .set(as(key, customer))
        .send({ provider: 'openai', apiKey: 'sk-test-fake-0000' })
        .expect(201);
    }
  });

  beforeEach(() => gateway.reset());

  afterAll(async () => {
    await app.close();
  });

  it('advertises redaction for chat capabilities', async () => {
    const res = await http().get('/v1/capabilities').set(as(seeded.keys.full, 'cust-a')).expect(200);
    expect(res.body.capabilities).toEqual([
      expect.objectContaining({ id: 'text.embed', supportsRedaction: false }),
      expect.objectContaining({ id: 'text.generate', supportsRedaction: true }),
      expect.objectContaining({ id: 'web.answer', supportsRedaction: false }),
      expect.objectContaining({ id: 'web.fetch', supportsRedaction: false }),
      expect.objectContaining({ id: 'web.search', supportsRedaction: false }),
    ]);
  });

  describe('policy', () => {
    it('is set on the product policy only, and validates custom patterns', async () => {
      const customer = await http()
        .put('/v1/model-policy')
        .set(as(seeded.keys.full, 'cust-a'))
        .send({ redaction: { mode: 'allowed' } })
        .expect(400);
      expect(JSON.stringify(customer.body)).toContain('redaction');
      await http()
        .put('/v1/model-policy')
        .set(as(seeded.keys.full))
        .send({ redaction: { mode: 'allowed', customPatterns: [{ name: 'BAD', pattern: '(unclosed' }] } })
        .expect(400);
      const ok = await http()
        .put('/v1/model-policy')
        .set(as(seeded.keys.full))
        .send({
          redaction: {
            mode: 'allowed',
            documentModes: ['text', 'image'],
            customPatterns: [{ name: 'APP_REF', pattern: 'APP-\\d{6}' }],
          },
        })
        .expect(200);
      expect(ok.body.effective.redaction).toMatchObject({ mode: 'allowed', documentModes: ['text', 'image'] });
      const inherited = await http().get('/v1/model-policy').set(as(seeded.keys.full, 'cust-a')).expect(200);
      expect(inherited.body.effective.redaction.mode).toBe('allowed');
    });
  });

  describe('POST /v1/ai/invoke', () => {
    it('sends placeholders to the gateway and records counts only', async () => {
      const res = await http().post('/v1/ai/invoke').set(as(seeded.keys.full, 'cust-a')).send(body()).expect(200);
      expect(res.body.redaction).toMatchObject({ applied: true, engine: 'full', entities: { EMAIL: 1, PERSON: 1 } });
      expect(gateway.calls).toHaveLength(1);
      expect(leaks(gateway.calls)).toEqual([]);
      await settle(app);
      const usage = await http()
        .get(`/v1/usage/requests/${res.body.requestId as string}`)
        .set(as(seeded.keys.full, 'cust-a'))
        .expect(200);
      expect(JSON.stringify(usage.body)).toContain('"redaction":{"entities":{"EMAIL":1,"PERSON":1}}');
      expect(leaks(usage.body)).toEqual([]);
    });

    it('fails closed with ai_redaction_failed and sends nothing', async () => {
      detector.failWith('failed', 'detection_failed');
      try {
        const res = await http().post('/v1/ai/invoke').set(as(seeded.keys.full, 'cust-a')).send(body()).expect(503);
        expect(res.body.error).toMatchObject({ code: 'ai_redaction_failed', retryable: true });
        expect(leaks(res.body)).toEqual([]);
        expect(gateway.calls).toHaveLength(0);
      } finally {
        detector.reset();
      }
    });

    it('rejects unsupported content with ai_redaction_unsupported', async () => {
      const res = await http()
        .post('/v1/ai/invoke')
        .set(as(seeded.keys.full, 'cust-a'))
        .send({ capability: 'text.embed', input: { texts: [EMAIL] }, redaction: {} })
        .expect(422);
      expect(res.body.error.code).toBe('ai_redaction_unsupported');
      expect(gateway.calls).toHaveLength(0);
    });

    it("never applies one product's policy to another", async () => {
      // p2 has not enabled redaction: asking for it is refused, and nothing is sent.
      const res = await http()
        .post('/v1/ai/invoke')
        .set(as(seeded.keys.otherProduct, 'cust-x'))
        .send(body())
        .expect(403);
      expect(res.body.error.code).toBe('ai_policy_denied');
      expect(gateway.calls).toHaveLength(0);
      // Without the switch, p2's request goes as sent: p1's custom pattern does not apply.
      await http()
        .post('/v1/ai/invoke')
        .set(as(seeded.keys.otherProduct, 'cust-x'))
        .send({ capability: 'text.generate', input: { messages: [{ role: 'user', content: 'APP-778812' }] } })
        .expect(200);
      expect(JSON.stringify(gateway.calls[0]!.request)).toContain('APP-778812');
    });

    it('rejects an unknown field in the redaction switch', async () => {
      const res = await http()
        .post('/v1/ai/invoke')
        .set(as(seeded.keys.full, 'cust-a'))
        .send(body({ mapping: { a: 'b' } }))
        .expect(400);
      expect(res.body.error.code).toBe('ai_validation');
    });
  });
});
