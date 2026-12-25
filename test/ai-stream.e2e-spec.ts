import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { platformMetrics } from '../src/observability/telemetry/telemetry.js';
import { vi, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiError } from '../src/ai/index.js';
import { type FakeGatewayAdapter, GATEWAY_ADAPTER } from '../src/gateway/index.js';
import { createTestApp } from './support/create-test-app.js';
import { type TestDatabase } from './support/database.js';
import { settle } from './support/settle.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

const MODEL = 'openai/gpt-4o-mini';

interface Event {
  event: string;
  data: Record<string, unknown>;
}

// Parses a text/event-stream body into its events (format: docs/contracts/openapi.json).
function events(body: string): Event[] {
  return body
    .split('\n\n')
    .filter((block) => block.trim() !== '')
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((l) => l.startsWith('event: '))!.slice('event: '.length);
      const data = JSON.parse(lines.find((l) => l.startsWith('data: '))!.slice('data: '.length)) as Record<
        string,
        unknown
      >;
      return { event, data };
    });
}

describe('Streaming invocation over HTTP (e2e)', () => {
  let app: NestFastifyApplication;
  let database: TestDatabase;
  let seeded: SeededTenancy;
  let gateway: FakeGatewayAdapter;
  const A = () => ({ authorization: `Bearer ${seeded.keys.full}`, 'x-customer-tenant-id': 'cust-a' });
  const body = (over: object = {}) => ({
    capability: 'text.generate',
    input: { messages: [{ role: 'user', content: 'private streamed prompt' }] },
    ...over,
  });
  const stream = (headers: Record<string, string>, payload: object) =>
    request(app.getHttpServer())
      .post('/v1/ai/stream')
      .set(headers)
      .send(payload)
      .buffer(true)
      .parse((res, done) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => done(null, text));
      });

  beforeAll(async () => {
    ({ app, database } = await createTestApp());
    seeded = await seedTenancy(app);
    gateway = app.get<FakeGatewayAdapter>(GATEWAY_ADAPTER);
    await request(app.getHttpServer())
      .post('/v1/credentials')
      .set(A())
      .send({ provider: 'openai', apiKey: 'sk-test-fake-0000' })
      .expect(201);
  });

  beforeEach(() => gateway.reset());

  afterAll(async () => {
    await app.close();
  });

  it('streams start, deltas and done as server-sent events and records one usage row', async () => {
    const res = await stream({ ...A(), 'x-request-id': 'corr-stream' }, body()).expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(res.headers['cache-control']).toBe('no-cache, no-transform');
    expect(res.headers['x-request-id']).toBe('corr-stream');
    expect(res.headers['server-timing']).toMatch(/dispatch;dur=[0-9.]+/);
    expect(res.headers['server-timing']).toMatch(/auth;dur=/);
    const all = events(res.body as string);
    expect(all[0]).toMatchObject({
      event: 'start',
      data: { v: 1, correlationId: 'corr-stream', model: { id: MODEL }, capability: { id: 'text.generate' } },
    });
    expect(all.slice(1, -1).every((e) => e.event === 'delta')).toBe(true);
    const text = all.flatMap((e) => (e.event === 'delta' ? [e.data.text as string] : [])).join('');
    expect(text).toMatch(/^fake response to 1 message/);
    expect(all.at(-1)).toMatchObject({ event: 'done', data: { usage: { source: 'provider_reported' } } });

    await settle(app);
    const requestId = all[0]!.data.requestId as string;
    const row = await request(app.getHttpServer()).get(`/v1/usage/requests/${requestId}`).set(A()).expect(200);
    expect(row.body).toMatchObject({ status: 'succeeded', attemptCount: 1 });
  });

  it('answers errors before the first event with the JSON error envelope', async () => {
    await stream({ authorization: 'Bearer prt_bogus' }, body()).expect(401);
    const invalid = await stream(A(), body({ capability: 'text.embed', input: { texts: ['a'] } })).expect(400);
    expect(JSON.parse(invalid.body as string)).toMatchObject({ error: { code: 'ai_validation' } });
    gateway.failNext(MODEL, 'provider_permanent', { times: 5 });
    const failed = await stream(A(), body({ model: MODEL })).expect(502);
    expect(JSON.parse(failed.body as string).error).toMatchObject({
      code: 'ai_provider_permanent',
      correlationId: expect.any(String),
    });
  });

  it('retries before the first chunk, invisibly to the client', async () => {
    gateway.failNext(MODEL, 'provider_transient');
    const all = events((await stream(A(), body()).expect(200)).body as string);
    expect(all.at(-1)).toMatchObject({
      event: 'done',
      data: { attempts: [{ outcome: 'provider_transient' }, { outcome: 'success' }] },
    });
  });

  it('ends with an error event when the provider fails mid-stream, and records the failure', async () => {
    const ends = vi.spyOn(platformMetrics, 'streamEnd');
    const original = gateway.stream.bind(gateway);
    gateway.stream = async function* () {
      yield await Promise.resolve({ type: 'delta' as const, text: 'partial ' });
      throw new AiError('provider_transient', 'The AI provider is temporarily unavailable');
    };
    try {
      const all = events((await stream(A(), body()).expect(200)).body as string);
      expect(all.map((e) => e.event)).toEqual(['start', 'delta', 'error']);
      expect(ends.mock.calls.map(([outcome]) => outcome)).toEqual(['error']);
      expect(all[2]!.data).toMatchObject({ error: { code: 'ai_provider_transient', retryable: true } });
      await settle(app);
      const rows = await database.client.query<{ status: string; error_code: string }>(
        'select status, error_code from ai_requests where id = $1',
        [all[0]!.data.requestId],
      );
      expect(rows.rows[0]).toEqual({ status: 'failed', error_code: 'provider_transient' });
    } finally {
      ends.mockRestore();
      gateway.stream = original;
    }
  });

  it('denies cross-customer and suspended-customer streams before any provider call', async () => {
    const customerLimited = { authorization: `Bearer ${seeded.keys.customerLimited}` };
    await stream({ ...customerLimited, 'x-customer-tenant-id': 'cust-b' }, body()).expect(403);
    await stream({ ...A(), 'x-customer-tenant-id': 'cust-suspended' }, body()).expect(403);
    expect(gateway.calls).toHaveLength(0);
  });

  it('never writes the prompt or streamed output to the ledger', async () => {
    await stream(A(), body()).expect(200);
    await settle(app);
    const rows = await database.client.query('select * from ai_requests');
    const attempts = await database.client.query('select * from ai_attempts');
    const dump = JSON.stringify([rows.rows, attempts.rows]);
    expect(dump).not.toContain('private streamed prompt');
    expect(dump).not.toContain('fake response');
  });
});
