import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Ajv2020 } from 'ajv/dist/2020.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiKeyRepository } from '../../src/platform-auth/index.js';
import { PLATFORM_ACTIONS, trustedProductScope } from '../../src/tenancy/index.js';
import { createTestApp } from '../support/create-test-app.js';
import { seedTenancy, type SeededTenancy } from '../support/tenancy-fixtures.js';

// Black-box contract suite for /v1/ai/* (ADR 0023). Assertions use only HTTP and the published
// document docs/contracts/openapi.json: every response body is validated against its schema and
// every error code/status pair against the documented catalog. Arrangement (tenants, keys,
// credentials, quotas) goes through the control plane. Another data-plane implementation passes
// the same suite by serving the same routes over a database the control plane compiled.

interface OpenApi {
  components: { schemas: Record<string, unknown> };
  paths: Record<string, { post: { responses: Record<string, { description: string }> } }>;
}

const spec = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, '../../docs/contracts/openapi.json'), 'utf8'),
) as OpenApi;
const ajv = new Ajv2020({ strict: false, formats: { uuid: /^[0-9a-f-]{36}$/ } });
ajv.addSchema({ $id: 'openapi', components: spec.components });
const validator = (name: string) => ajv.getSchema(`openapi#/components/schemas/${name}`)!;

function expectSchema(name: string, value: unknown): void {
  const validate = validator(name);
  if (!validate(value)) throw new Error(`${name}: ${ajv.errorsText(validate.errors)} in ${JSON.stringify(value)}`);
}

const MODEL = 'openai/gpt-4o-mini';
const chat = (over: object = {}) => ({
  capability: 'text.generate',
  input: { messages: [{ role: 'user', content: 'contract prompt' }] },
  ...over,
});

describe('AI data-plane contract (black-box)', () => {
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  let resourceLimited: string;
  const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
  const A = () => ({ ...bearer(seeded.keys.full), 'x-customer-tenant-id': 'cust-a' });
  const http = () => request(app.getHttpServer());
  const invoke = (headers: Record<string, string>, body: unknown) =>
    http()
      .post('/v1/ai/invoke')
      .set(headers)
      .send(body as object);

  // Asserts a documented error: status, code, envelope schema, correlation header.
  async function expectError(
    pending: request.Test,
    status: number,
    code: string,
  ): Promise<{ code: string; message: string; retryAfterMs?: number }> {
    const res = await pending;
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    expectSchema('ErrorEnvelope', res.body);
    expect(res.body.error.code).toBe(code);
    expect(res.body.error.correlationId).toBe(res.headers['x-request-id']);
    for (const route of ['/ai/invoke', '/ai/stream']) {
      expect(spec.paths[route]!.post.responses[String(status)]!.description).toContain(code);
    }
    return (res.body as { error: { code: string; message: string; retryAfterMs?: number } }).error;
  }

  beforeAll(async () => {
    ({ app } = await createTestApp());
    seeded = await seedTenancy(app);
    resourceLimited = (
      await app.get(ApiKeyRepository).issue(trustedProductScope('p1'), {
        name: 'contract resource-limited',
        scopes: PLATFORM_ACTIONS,
        expiresAt: null,
        allowedCustomerTenantIds: ['cust-a'],
        allowedResourceTypes: ['collection'],
      })
    ).plaintext;
    for (const customer of ['cust-a', 'cust-b']) {
      await http()
        .post('/v1/credentials')
        .set({ ...bearer(seeded.keys.full), 'x-customer-tenant-id': customer })
        .send({ provider: 'openai', apiKey: `sk-test-fake-${customer}-0000` })
        .expect(201);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('validates against the published schemas (sanity)', () => {
    expect(() => expectSchema('AIResponse', { requestId: 'x' })).toThrow();
    expect(() =>
      expectSchema('ErrorEnvelope', { error: { code: 'made_up', message: 'm', correlationId: 'c' } }),
    ).toThrow();
    expect(() => expectSchema('StreamEvent', { type: 'delta' })).toThrow();
  });

  describe('success', () => {
    it('invoke returns a documented AIResponse with correlation and timing headers', async () => {
      const res = await invoke({ ...A(), 'x-request-id': 'contract-1' }, chat()).expect(200);
      expectSchema('AIResponse', res.body);
      expect(res.body).toMatchObject({ correlationId: 'contract-1', model: { id: MODEL } });
      expect(res.headers['x-request-id']).toBe('contract-1');
      expect(res.headers['server-timing']).toMatch(/dispatch;dur=[0-9.]+/);
      expect(res.headers['server-timing']).toMatch(/(^|, )overhead;dur=[0-9.]+$/);
    });

    it('invoke serves embeddings and structured output', async () => {
      const embed = await invoke(A(), { capability: 'text.embed', input: { texts: ['a', 'b'] } }).expect(200);
      expectSchema('AIResponse', embed.body);
      expect(embed.body.output.type).toBe('embeddings');
      const json = await invoke(
        A(),
        chat({ responseFormat: { type: 'json_schema', name: 'r', schema: { type: 'object' } } }),
      ).expect(200);
      expectSchema('AIResponse', json.body);
      expect(json.body.output.type).toBe('json');
    });

    it('stream returns documented events in order', async () => {
      const res = await http()
        .post('/v1/ai/stream')
        .set(A())
        .send(chat())
        .buffer(true)
        .parse((r, done) => {
          let text = '';
          r.setEncoding('utf8');
          r.on('data', (c: string) => (text += c));
          r.on('end', () => done(null, text));
        })
        .expect(200);
      expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
      const events = (res.body as string)
        .split('\n\n')
        .filter((b) => b !== '')
        .map((block) => {
          const [eventLine, dataLine, ...rest] = block.split('\n');
          expect(rest).toEqual([]);
          const type = eventLine!.replace(/^event: /, '');
          return { type, ...(JSON.parse(dataLine!.replace(/^data: /, '')) as object) };
        });
      for (const event of events) expectSchema('StreamEvent', event);
      expect(events[0]!.type).toBe('start');
      expect(events.at(-1)!.type).toBe('done');
      expect(events.slice(1, -1).every((e) => e.type === 'delta')).toBe(true);
    });
  });

  describe('validation errors', () => {
    it.each<[string, unknown]>([
      ['unknown capability', chat({ capability: 'image.generate' })],
      ['missing input', { capability: 'text.generate' }],
      ['empty messages', chat({ input: { messages: [] } })],
      ['unknown field', chat({ temperature_override: 2 })],
      ['identity field in the body', chat({ productTenantId: 'p2' })],
      ['model not on the platform', chat({ model: 'openai/does-not-exist' })],
      ['timeout out of range', chat({ timeoutMs: 10 })],
    ])('%s → 400 ai_validation, before any provider call', async (_label, body) => {
      await expectError(invoke(A(), body), 400, 'ai_validation');
    });

    it('malformed tenant headers → 400 validation_failed', async () => {
      const error = await expectError(
        invoke({ ...A(), 'x-customer-tenant-id': 'bad id!' }, chat()),
        400,
        'validation_failed',
      );
      expect(JSON.stringify(error)).not.toContain('bad id!');
    });

    it('non-JSON body → 400 bad_request', async () => {
      await expectError(
        http()
          .post('/v1/ai/invoke')
          .set({ ...A(), 'content-type': 'application/json' })
          .send('{not json'),
        400,
        'bad_request',
      );
    });

    it('streaming an embedding → 400 ai_validation', async () => {
      await expectError(
        http()
          .post('/v1/ai/stream')
          .set(A())
          .send({ capability: 'text.embed', input: { texts: ['a'] } }),
        400,
        'ai_validation',
      );
    });
  });

  describe('authentication', () => {
    it.each([
      ['no key', {}],
      ['malformed key', bearer('prt_nope')],
      ['unknown key', bearer(`prt_test_${'a'.repeat(24)}_${'b'.repeat(64)}`)],
    ])('%s → 401 unauthenticated', async (_label, headers) => {
      await expectError(invoke(headers, chat()), 401, 'unauthenticated');
    });

    it('revoked, expired and other-environment keys → 401 unauthenticated', async () => {
      for (const key of [seeded.keys.revoked, seeded.keys.expired, seeded.keys.wrongEnvironment]) {
        await expectError(invoke({ ...bearer(key), 'x-customer-tenant-id': 'cust-a' }, chat()), 401, 'unauthenticated');
      }
    });

    it('a key without ai:invoke → 403 insufficient_scope', async () => {
      await expectError(
        invoke(
          {
            ...bearer(seeded.keys.limited),
            'x-customer-tenant-id': 'cust-a',
            'x-resource-type': 'collection',
            'x-resource-id': 'c1',
          },
          chat(),
        ),
        403,
        'insufficient_scope',
      );
    });
  });

  describe('tenant isolation', () => {
    it('cross-product: another product’s key cannot act for this product’s customer', async () => {
      await expectError(
        invoke({ ...bearer(seeded.keys.otherProduct), 'x-customer-tenant-id': 'cust-a' }, chat()),
        403,
        'tenant_context_denied',
      );
    });

    it('cross-customer: a key limited to cust-a cannot act for cust-b', async () => {
      await expectError(
        invoke({ ...bearer(seeded.keys.customerLimited), 'x-customer-tenant-id': 'cust-b' }, chat()),
        403,
        'tenant_context_denied',
      );
      await invoke({ ...bearer(seeded.keys.customerLimited), 'x-customer-tenant-id': 'cust-a' }, chat()).expect(200);
    });

    it('cross-resource: a key limited to "collection" cannot act on another resource type', async () => {
      const headers = { ...bearer(resourceLimited), 'x-customer-tenant-id': 'cust-a' };
      await expectError(
        invoke({ ...headers, 'x-resource-type': 'folder', 'x-resource-id': 'f1' }, chat()),
        403,
        'tenant_context_denied',
      );
      await invoke({ ...headers, 'x-resource-type': 'collection', 'x-resource-id': 'c1' }, chat()).expect(200);
    });

    it('an unknown customer is refused', async () => {
      await expectError(invoke({ ...A(), 'x-customer-tenant-id': 'cust-zz' }, chat()), 403, 'tenant_context_denied');
    });

    it('suspended customer and suspended product are refused', async () => {
      await expectError(
        invoke({ ...A(), 'x-customer-tenant-id': 'cust-suspended' }, chat()),
        403,
        'tenant_context_denied',
      );
      await expectError(invoke(bearer(seeded.keys.suspendedProduct), chat()), 403, 'tenant_context_denied');
    });

    it('a customer’s idempotency key does not collide with another customer’s', async () => {
      const body = chat({ idempotencyKey: 'contract-idem-1' });
      await invoke(A(), body).expect(200);
      await expectError(invoke(A(), body), 409, 'ai_duplicate_request');
      await invoke({ ...bearer(seeded.keys.full), 'x-customer-tenant-id': 'cust-b' }, body).expect(200);
    });
  });

  describe('quotas', () => {
    afterAll(async () => {
      await http().put('/v1/quotas/day').set(A()).send({}).expect(200);
    });

    it('over-quota → 429 ai_quota_exceeded with Retry-After, other customers unaffected', async () => {
      await http().put('/v1/quotas/day').set(A()).send({ maxTokens: 1 }).expect(200);
      const error = await expectError(invoke(A(), chat()), 429, 'ai_quota_exceeded');
      expect(error.retryAfterMs).toBeGreaterThan(0);
      const res = await invoke(A(), chat());
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      await invoke({ ...bearer(seeded.keys.full), 'x-customer-tenant-id': 'cust-b' }, chat()).expect(200);
    });
  });

  describe('policy', () => {
    afterAll(async () => {
      await http().put('/v1/model-policy').set(bearer(seeded.keys.full)).send({}).expect(200);
    });

    it('a model outside the product policy → 403 ai_policy_denied', async () => {
      await http()
        .put('/v1/model-policy')
        .set(bearer(seeded.keys.full))
        .send({ allowedModels: [MODEL] })
        .expect(200);
      await expectError(invoke(A(), chat({ model: 'openai/gpt-4o' })), 403, 'ai_policy_denied');
    });

    // cust-a-child's parent (cust-a) has a credential; hierarchy grants nothing (ADR 0016).
    it('no credential for the provider in this scope → 422 ai_credential_unavailable', async () => {
      await expectError(
        invoke({ ...bearer(seeded.keys.full), 'x-customer-tenant-id': 'cust-a-child' }, chat()),
        422,
        'ai_credential_unavailable',
      );
    });
  });
});
