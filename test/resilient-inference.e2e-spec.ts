import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AdminAgent, seedAdmin } from './support/admin.js';
import { type AppConfig } from '../src/config/index.js';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiError, AiService } from '../src/ai/index.js';
import { type FakeGatewayAdapter, GATEWAY_ADAPTER } from '../src/gateway/index.js';
import { type RequestContext } from '../src/platform-auth/index.js';
import { PLATFORM_ACTIONS } from '../src/tenancy/index.js';
import { createTestApp } from './support/create-test-app.js';
import { type TestDatabase } from './support/database.js';
import { settle } from './support/settle.js';
import { seedTenancy, type SeededTenancy, limitedKeyHeaders } from './support/tenancy-fixtures.js';

const PRIMARY = 'openai/gpt-4o-mini';
const FALLBACK = 'openai/gpt-4o';

interface InvokeBody {
  requestId: string;
  model: { id: string };
  attempts: { attemptNumber: number; modelId: string; outcome: string }[];
}
interface LedgerView {
  status: string;
  errorCode: string | null;
  attemptCount: number;
  payer: string | null;
  credentialMode: string | null;
  model: string | null;
  attempts: { attemptNumber: number; outcome: string; usage: { source: string; totalTokens?: number } }[];
}

const generate = (extra: object = {}) => ({
  capability: 'text.generate',
  input: { messages: [{ role: 'user', content: 'hello' }] },
  ...extra,
});

const embed = () => ({ capability: 'text.embed', input: { texts: ['hello world'] } });

describe('Resilient inference, quotas, idempotency and the usage ledger (e2e)', () => {
  let app: NestFastifyApplication;
  let config: AppConfig;
  let database: TestDatabase;
  let seeded: SeededTenancy;
  let gateway: FakeGatewayAdapter;

  const as = (key: string, customer?: string) => ({
    authorization: `Bearer ${key}`,
    ...(customer !== undefined && { 'x-customer-tenant-id': customer }),
  });
  const http = () => request(app.getHttpServer());
  const A = () => as(seeded.keys.full, 'cust-a');
  const invoke = (headers: Record<string, string>, body: object) =>
    http().post('/v1/ai/invoke').set(headers).send(body);
  const ledger = async (id: string, headers = A()) => {
    await settle(app);
    return (await http().get(`/v1/usage/requests/${id}`).set(headers).expect(200)).body as LedgerView;
  };
  const putPolicy = (headers: Record<string, string>, body: object) =>
    http().put('/v1/model-policy').set(headers).send(body).expect(200);
  const credentialOf = async (customer: string) => {
    await settle(app);
    const list = await http().get('/v1/credentials').set(as(seeded.keys.full, customer)).expect(200);
    return (list.body as { credentials: { id: string; status: string; provider: string }[] }).credentials.find(
      (c) => c.provider === 'openai',
    )!;
  };

  beforeAll(async () => {
    ({ app, database, config } = await createTestApp({
      env: { AI_RETRY_BASE_DELAY_MS: '1', AI_RETRY_MAX_DELAY_MS: '200', AI_ROTATION_GRACE_MS: '60000' },
    }));
    seeded = await seedTenancy(app);
    gateway = app.get<FakeGatewayAdapter>(GATEWAY_ADAPTER);
    for (const customer of ['cust-a', 'cust-b']) {
      await http()
        .post('/v1/credentials')
        .set(as(seeded.keys.full, customer))
        .send({ provider: 'openai', apiKey: `sk-test-fake-${customer}-0000` })
        .expect(201);
    }
  });

  beforeEach(() => {
    gateway.reset();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('retries', () => {
    it('retries a rate-limited attempt, honouring Retry-After, and records both attempts', async () => {
      gateway.failNext(PRIMARY, 'rate_limited', { retryAfterMs: 20 });
      const res = await invoke(A(), generate()).expect(200);
      const body = res.body as InvokeBody;
      expect(body.attempts.map((a) => a.outcome)).toEqual(['rate_limited', 'success']);
      expect(gateway.calls.map((c) => c.attemptNumber)).toEqual([1, 2]);
      const row = await ledger(body.requestId);
      expect(row).toMatchObject({
        status: 'succeeded',
        attemptCount: 2,
        payer: 'provider_direct',
        credentialMode: 'customer_byok',
      });
      expect(row.attempts.map((a) => a.outcome)).toEqual(['rate_limited', 'success']);
    });

    it.each(['provider_transient', 'timeout'] as const)(
      'retries %s once, then fails with bounded attempts',
      async (code) => {
        gateway.failNext(PRIMARY, code, { times: 5 });
        const res = await invoke(A(), generate()).expect(code === 'timeout' ? 504 : 502);
        expect(res.body.error).toMatchObject({ code: `ai_${code}`, retryable: true });
        expect(gateway.calls).toHaveLength(2);
      },
    );

    it('does not retry permanent failures', async () => {
      gateway.failNext(PRIMARY, 'provider_permanent', { times: 5 });
      await invoke(A(), generate()).expect(502);
      expect(gateway.calls).toHaveLength(1);
    });

    it('fails closed on malformed structured output without retrying, keeping the attempt’s usage', async () => {
      const res = await invoke(
        A(),
        generate({
          responseFormat: {
            type: 'json_schema',
            name: 'r',
            schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
          },
        }),
      ).expect(502);
      expect(res.body.error.code).toBe('ai_output_invalid');
      expect(gateway.calls).toHaveLength(1);
      await settle(app);
      const [latest] = (await http().get('/v1/usage/requests?limit=1').set(A()).expect(200)).body.requests as {
        id: string;
      }[];
      const row = await ledger(latest!.id);
      expect(row).toMatchObject({ status: 'failed', errorCode: 'output_invalid', attemptCount: 1 });
      expect(row.attempts[0]!.usage.source).toBe('provider_reported');
    });
  });

  describe('deadlines and cancellation', () => {
    it('terminates a hanging provider call at the request deadline', async () => {
      await putPolicy(as(seeded.keys.full), { allowedModels: null });
      // The fake "hang" behaviour is selected by model name; route it through a scripted catalog model.
      const service = app.get(AiService);
      const ctx = context('cust-a', seeded.keyIds.full);
      const started = Date.now();
      const slow = gatewayHang(gateway, PRIMARY);
      const error = await service.invoke(ctx, generate({ timeoutMs: 1000 })).catch((e: unknown) => e);
      slow.restore();
      expect(error).toBeInstanceOf(AiError);
      expect((error as AiError).code).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(2500);
    });

    it('propagates caller cancellation and records it', async () => {
      const service = app.get(AiService);
      const controller = new AbortController();
      const slow = gatewayHang(gateway, PRIMARY);
      setTimeout(() => controller.abort(), 30);
      const error = await service
        .invoke(context('cust-a', seeded.keyIds.full), generate(), controller.signal)
        .catch((e: unknown) => e);
      slow.restore();
      expect((error as AiError).code).toBe('cancelled');
      await settle(app);
      const [latest] = (await http().get('/v1/usage/requests?limit=1').set(A()).expect(200)).body.requests as {
        id: string;
      }[];
      expect(await ledger(latest!.id)).toMatchObject({ status: 'failed', errorCode: 'cancelled', attemptCount: 1 });
    });
  });

  describe('fallbacks', () => {
    beforeAll(async () => {
      await putPolicy(as(seeded.keys.full), { fallbackModels: { chat: [FALLBACK, 'anthropic/claude-haiku-5-5'] } });
    });

    it('falls back to a policy-approved model with the caller’s own credential', async () => {
      gateway.failNext(PRIMARY, 'provider_transient', { times: 2 });
      const res = await invoke(A(), generate()).expect(200);
      const body = res.body as InvokeBody;
      expect(body.model.id).toBe(FALLBACK);
      expect(body.attempts.map((a) => [a.modelId, a.outcome])).toEqual([
        [PRIMARY, 'provider_transient'],
        [PRIMARY, 'provider_transient'],
        [FALLBACK, 'success'],
      ]);
      expect(gateway.calls.at(-1)!.route.credential.owner.customerTenantId).toBe('cust-a');
    });

    it('falls back immediately when Retry-After is longer than the platform waits', async () => {
      gateway.failNext(PRIMARY, 'rate_limited', { retryAfterMs: 60_000 });
      const body = (await invoke(A(), generate()).expect(200)).body as InvokeBody;
      expect(body.attempts.map((a) => a.modelId)).toEqual([PRIMARY, FALLBACK]);
    });

    it('stops when fallbacks are exhausted, within the attempt cap', async () => {
      gateway.failNext(PRIMARY, 'provider_transient', { times: 5 });
      gateway.failNext(FALLBACK, 'provider_transient', { times: 5 });
      const res = await invoke(A(), generate()).expect(502);
      expect(res.body.error.code).toBe('ai_provider_transient');
      // The Anthropic fallback has no credential in cust-a's scope, so it is never tried.
      expect(gateway.calls.map((c) => c.route.model.id)).toEqual([PRIMARY, PRIMARY, FALLBACK]);
    });

    it('never falls back for an explicitly requested model', async () => {
      gateway.failNext(PRIMARY, 'provider_transient', { times: 5 });
      await invoke(A(), generate({ model: PRIMARY })).expect(502);
      expect(gateway.calls.every((c) => c.route.model.id === PRIMARY)).toBe(true);
    });

    afterAll(async () => {
      await putPolicy(as(seeded.keys.full), {});
    });
  });

  describe('invalid credentials and rotation', () => {
    it('retries once right after a rotation instead of invalidating the key', async () => {
      const cred = await credentialOf('cust-b');
      await http()
        .post(`/v1/credentials/${cred.id}/rotate`)
        .set(as(seeded.keys.full, 'cust-b'))
        .send({ apiKey: 'sk-test-fake-cust-b-rotated-1111' })
        .expect(200);
      gateway.failNext(PRIMARY, 'invalid_credential');
      const body = (await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(200)).body as InvokeBody;
      expect(body.attempts.map((a) => a.outcome)).toEqual(['invalid_credential', 'success']);
      expect((await credentialOf('cust-b')).status).toBe('active');
    });

    it('marks the credential invalid when the provider rejects it, telling the product to update it', async () => {
      gateway.failNext(PRIMARY, 'invalid_credential', { times: 2 });
      const res = await invoke(A(), generate()).expect(422);
      expect(res.body.error).toMatchObject({ code: 'ai_invalid_credential' });
      expect(res.body.error.message).toMatch(/update the provider key/);
      expect(gateway.calls).toHaveLength(1);
      expect((await credentialOf('cust-a')).status).toBe('invalid');
      // Further requests fail before any provider call until the key is rotated.
      await invoke(A(), generate()).expect(422, /ai_credential_unavailable/);
      expect(gateway.calls).toHaveLength(1);
      const cred = await credentialOf('cust-a');
      await http()
        .post(`/v1/credentials/${cred.id}/rotate`)
        .set(A())
        .send({ apiKey: 'sk-test-fake-cust-a-new-2222' })
        .expect(200);
      await invoke(A(), generate()).expect(200);
    });
  });

  describe('quotas', () => {
    afterAll(async () => {
      for (const headers of [as(seeded.keys.full), A()]) {
        await http().put('/v1/quotas/day').set(headers).send({}).expect(200);
      }
    });

    it('rejects over-limit requests predictably with a reset hint, before the provider call', async () => {
      await settle(app);
      const status = await http().get('/v1/quotas').set(A()).expect(200);
      expect(status.body.quotas).toEqual([]);
      const used = (await http().put('/v1/quotas/day').set(A()).send({ maxRequests: 1 }).expect(200)).body.quotas[0]
        .requests as number;
      // The limit counts today's requests already made by cust-a.
      await http()
        .put('/v1/quotas/day')
        .set(A())
        .send({ maxRequests: used + 1 })
        .expect(200);
      await invoke(A(), generate()).expect(200);
      const calls = gateway.calls.length;
      const res = await invoke(A(), generate()).expect(429);
      expect(res.body.error).toMatchObject({ code: 'ai_quota_exceeded', retryable: false });
      expect(res.body.error.message).toMatch(/customer daily request quota/);
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(gateway.calls.length).toBe(calls);
      // cust-b is unaffected by cust-a's quota.
      await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(200);
    });

    it('applies product-wide quotas to every customer and requires billing:manage to set them', async () => {
      await http().put('/v1/quotas/day').set(A()).send({}).expect(200);
      await http().put('/v1/quotas/day').set(as(seeded.keys.full)).send({ maxTokens: 1 }).expect(200);
      await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(429, /token quota/);
      await http().put('/v1/quotas/day').set(limitedKeyHeaders(seeded)).send({ maxRequests: 5 }).expect(403);
    });

    it('counts embedding tokens toward token quotas', async () => {
      await http().put('/v1/quotas/day').set(as(seeded.keys.full)).send({}).expect(200);
      await settle(app);
      const tokensUsed = (await http().put('/v1/quotas/day').set(A()).send({ maxTokens: 1 }).expect(200)).body.quotas[0]
        .tokens as number;
      await http()
        .put('/v1/quotas/day')
        .set(A())
        .send({ maxTokens: tokensUsed + 1 })
        .expect(200);
      await invoke(A(), embed()).expect(200);
      await invoke(A(), embed()).expect(429, /token quota/);
      await http().put('/v1/quotas/day').set(A()).send({}).expect(200);
    });

    it('limits concurrency with a shared lease, reports it and frees the slot', async () => {
      await http().put('/v1/quotas/day').set(as(seeded.keys.full)).send({}).expect(200);
      await http().put('/v1/quotas/day').set(A()).send({ maxConcurrent: 1 }).expect(200);
      const slow = gatewayHang(gateway, PRIMARY);
      const pending = invoke(A(), generate({ timeoutMs: 1500 }));
      const first = pending.then((r) => r.status);
      await new Promise((r) => setTimeout(r, 200));
      const refused = await invoke(A(), generate()).expect(429, /customer concurrency limit/);
      expect(refused.headers['retry-after']).toBe('1');
      const running = (await http().get('/v1/quotas').set(A()).expect(200)).body.quotas;
      expect(running).toEqual([expect.objectContaining({ level: 'customer', maxConcurrent: 1, concurrent: 1 })]);
      // Another customer of the product is not limited by cust-a's lease: it reaches the (stalled)
      // gateway and times out instead of being refused.
      await invoke(as(seeded.keys.full, 'cust-b'), generate({ timeoutMs: 1000 })).expect(504);
      slow.restore();
      expect(await first).toBe(504);
      const done = (await http().get('/v1/quotas').set(A()).expect(200)).body.quotas;
      expect(done).toEqual([expect.objectContaining({ concurrent: 0 })]);
      await invoke(A(), generate()).expect(200);
      await http().put('/v1/quotas/day').set(A()).send({}).expect(200);
    });
  });

  describe('idempotency', () => {
    it('executes a keyed request once and never duplicates the logical usage record', async () => {
      const body = generate({ idempotencyKey: 'order-42' });
      const first = (await invoke(A(), body).expect(200)).body as InvokeBody;
      const calls = gateway.calls.length;
      const again = await invoke(A(), body).expect(409);
      expect(again.body.error.code).toBe('ai_duplicate_request');
      expect(again.body.error.message).toContain(first.requestId);
      expect(gateway.calls.length).toBe(calls);
      const changed = await invoke(
        A(),
        generate({ idempotencyKey: 'order-42', input: { messages: [{ role: 'user', content: 'other' }] } }),
      ).expect(409);
      expect(changed.body.error.message).toMatch(/different request/);
      await settle(app);
      const rows = await database.client.query<{ n: number }>(
        "select count(*)::int as n from ai_requests where idempotency_key = 'order-42'",
      );
      expect(rows.rows[0]!.n).toBe(1);
      // The same key in another customer's scope is a different request.
      await invoke(as(seeded.keys.full, 'cust-b'), body).expect(200);
    });
  });

  describe('usage reporting and audit', () => {
    it('reconciles logical requests and attempts without double-counting', async () => {
      gateway.failNext(PRIMARY, 'rate_limited', { retryAfterMs: 1 });
      await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(200);
      await settle(app);
      const from = new Date(Date.now() - 3_600_000).toISOString();
      const to = new Date(Date.now() + 3_600_000).toISOString();
      const res = await http()
        .get('/v1/usage/summary')
        .query({ from, to, groupBy: 'status,payer' })
        .set(as(seeded.keys.full, 'cust-b'))
        .expect(200);
      const rows = res.body.rows as { group: { status: string }; requests: number; attempts: number }[];
      const succeeded = rows.find((r) => r.group.status === 'succeeded')!;
      expect(succeeded.attempts).toBeGreaterThan(succeeded.requests);
    });

    it('totals tokens across embedding and generation traffic, including rows stored without a total', async () => {
      const B = () => as(seeded.keys.full, 'cust-b');
      await invoke(B(), embed()).expect(200);
      await invoke(B(), generate()).expect(200);
      await settle(app);
      const from = new Date(Date.now() - 3_600_000).toISOString();
      const to = new Date(Date.now() + 3_600_000).toISOString();
      const summary = async () =>
        (await http().get('/v1/usage/summary').query({ from, to }).set(B()).expect(200)).body.rows[0] as {
          inputTokens: number;
          outputTokens: number;
          totalTokens: number;
        };
      const before = await summary();
      expect(before.totalTokens).toBe(before.inputTokens + before.outputTokens);
      // Rows recorded before totals were derived for embeddings have no total; they still count.
      // (The ledger is append-only; replication mode skips that trigger to simulate old rows.)
      await database.client.exec(`
        set session_replication_role = replica;
        update ai_attempts set total_tokens = null where customer_tenant_id = 'cust-b' and output_tokens is null;
        set session_replication_role = origin;`);
      expect(await summary()).toEqual(before);
    });

    it('reports across customers only with an explicit grant', async () => {
      const from = new Date(Date.now() - 3_600_000).toISOString();
      const to = new Date(Date.now() + 3_600_000).toISOString();
      const all = await http()
        .get('/v1/usage/summary')
        .query({ from, to, groupBy: 'customer', customerTenantId: '*' })
        .set(as(seeded.keys.full))
        .expect(200);
      const customers = (all.body.rows as { group: { customer: string } }[]).map((r) => r.group.customer).sort();
      expect(customers).toEqual(['cust-a', 'cust-b']);
      await http()
        .get('/v1/usage/summary')
        .query({ from, to, customerTenantId: '*' })
        .set(as(seeded.keys.otherProduct))
        .expect(404);
      await http().get('/v1/usage/summary').query({ from, to, customerTenantId: 'cust-b' }).set(A()).expect(400);
      // Exact scope: product-level rows only, none here.
      const own = await http().get('/v1/usage/summary').query({ from, to }).set(as(seeded.keys.full)).expect(200);
      expect(own.body.rows[0].requests).toBe(0);
    });

    it('never shows another tenant’s request records', async () => {
      await settle(app);
      const [latest] = (await http().get('/v1/usage/requests?limit=1').set(A()).expect(200)).body.requests as {
        id: string;
      }[];
      await http().get(`/v1/usage/requests/${latest!.id}`).set(as(seeded.keys.full, 'cust-b')).expect(404);
      await http().get(`/v1/usage/requests/${latest!.id}`).set(as(seeded.keys.otherProduct)).expect(404);
    });

    it('resolves the payer from the billing policy, not the credential', async () => {
      const operator = new AdminAgent(app);
      await operator.signIn(await seedAdmin(app, config, 'payer-operator', 'owner'));
      expect(
        (await operator.inProduct('p1', 'put', '/v1/billing-policy', { byokPayer: 'product_tenant' })).status,
      ).toBe(200);
      const body = (await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(200)).body as InvokeBody;
      expect((await ledger(body.requestId, as(seeded.keys.full, 'cust-b'))).payer).toBe('product_tenant');
      expect(
        (
          await operator.inProduct(
            'p1',
            'put',
            '/v1/billing-policy',
            { byokPayer: 'customer_tenant' },
            { 'x-customer-tenant-id': 'cust-b' },
          )
        ).status,
      ).toBe(200);
      const next = (await invoke(as(seeded.keys.full, 'cust-b'), generate()).expect(200)).body as InvokeBody;
      expect((await ledger(next.requestId, as(seeded.keys.full, 'cust-b'))).payer).toBe('customer_tenant');
      await http().put('/v1/billing-policy').set(limitedKeyHeaders(seeded)).send({}).expect(403);
    });

    it('exposes a tenant-scoped, secret-free audit trail', async () => {
      const res = await http().get('/v1/audit-events').set(as(seeded.keys.full, 'cust-a')).expect(200);
      const actions = (res.body.events as { action: string }[]).map((e) => e.action);
      expect(actions).toEqual(
        expect.arrayContaining(['credential.created', 'credential.marked_invalid', 'quota.updated']),
      );
      expect(JSON.stringify(res.body)).not.toContain('sk-test-fake');
      await http().get('/v1/audit-events').set(limitedKeyHeaders(seeded)).expect(403);
    });
  });
});

function context(customerTenantId: string, apiKeyId: string): RequestContext {
  return {
    productTenantId: 'p1',
    customerTenantId,
    resourceScope: null,
    scopes: PLATFORM_ACTIONS,
    correlationId: 'corr-direct',
    environment: 'test',
    principal: { kind: 'product_api_key', apiKeyId },
    actorId: null,
  };
}

// Makes the fake gateway hang for one model until the signal aborts.
function gatewayHang(gateway: FakeGatewayAdapter, modelId: string): { restore: () => void } {
  const original = gateway.invoke.bind(gateway);
  gateway.invoke = (invocation, signal) =>
    invocation.route.model.id === modelId
      ? new Promise((_, reject) => {
          gateway.calls.push(invocation);
          signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        })
      : original(invocation, signal);
  return {
    restore: () => {
      gateway.invoke = original;
    },
  };
}
