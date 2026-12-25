import { inspect } from 'node:util';
import { Body, Controller, Injectable, Logger, type OnModuleInit, Post } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { JobError, type JobHandler, JobHandlerRegistry, JobQueue, JobWorker } from '../src/jobs/index.js';
import { ApiKeyRepository, Ctx, type RequestContext, RequireScopes } from '../src/platform-auth/index.js';
import { trustedProductScope } from '../src/tenancy/index.js';
import { createTestApp } from './support/create-test-app.js';
import { type TestDatabase } from './support/database.js';
import { seedTenancy, type SeededTenancy, limitedKeyHeaders } from './support/tenancy-fixtures.js';

const SECRET_CONTENT = 'confidential-document-body-text';

// A sample job: counts side effects per idempotent input, and fails on demand.
@Injectable()
class SampleJobHandler implements JobHandler<{ text: string; mode: string }>, OnModuleInit {
  readonly type = 'test.sample';
  readonly effects: string[] = [];
  failuresLeft = 0;

  constructor(private readonly registry: JobHandlerRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  parse(payload: unknown) {
    return z.object({ text: z.string(), mode: z.string() }).parse(payload);
  }

  async handle(_ctx: RequestContext, payload: { text: string; mode: string }, signal: AbortSignal) {
    if (payload.mode === 'hang') {
      await new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }),
      );
    }
    if (payload.mode === 'permanent') throw new JobError('unsupported_input', false);
    if (payload.mode === 'flaky' && this.failuresLeft-- > 0) throw new JobError('upstream_unavailable', true);
    if (payload.mode === 'crash') throw new Error(`unexpected failure with ${payload.text}`);
    this.effects.push(payload.text);
    return { characters: payload.text.length };
  }
}

@Controller('test-jobs')
class SampleJobController {
  constructor(private readonly queue: JobQueue) {}

  @Post()
  @RequireScopes('jobs:manage')
  async enqueue(
    @Ctx() ctx: RequestContext,
    @Body() body: { text: string; mode?: string; key?: string; maxAttempts?: number; timeoutMs?: number },
  ) {
    const { job, created } = await this.queue.enqueue(ctx, {
      type: 'test.sample',
      payload: { text: body.text, mode: body.mode ?? 'ok' },
      ...(body.key !== undefined && { idempotencyKey: body.key }),
      ...(body.maxAttempts !== undefined && { maxAttempts: body.maxAttempts }),
      ...(body.timeoutMs !== undefined && { timeoutMs: body.timeoutMs }),
    });
    return { id: job.id, created };
  }
}

describe('Durable jobs and worker (e2e)', () => {
  let app: NestFastifyApplication;
  let database: TestDatabase;
  let seeded: SeededTenancy;
  let worker: JobWorker;
  let handler: SampleJobHandler;
  const logged: unknown[] = [];

  const as = (key: string, customer?: string) => ({
    authorization: `Bearer ${key}`,
    ...(customer !== undefined && { 'x-customer-tenant-id': customer }),
  });
  const http = () => request(app.getHttpServer());
  const A = () => as(seeded.keys.full, 'cust-a');
  const enqueue = async (body: object, headers = A()) =>
    (await http().post('/v1/test-jobs').set(headers).send(body).expect(201)).body as { id: string; created: boolean };
  const status = async (id: string, headers = A()) =>
    (await http().get(`/v1/jobs/${id}`).set(headers).expect(200)).body as Record<string, unknown>;
  const later = (ms: number) => new Date(Date.now() + ms);

  beforeAll(async () => {
    for (const level of ['log', 'error', 'warn'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    ({ app, database } = await createTestApp({
      env: { JOBS_MAX_PAYLOAD_BYTES: '4096' },
      extra: { controllers: [SampleJobController], providers: [SampleJobHandler] },
    }));
    seeded = await seedTenancy(app);
    worker = app.get(JobWorker);
    handler = app.get(SampleJobHandler);
  });

  beforeEach(async () => {
    // Drain anything left by a previous test.
    while (await worker.runOnce(later(3_600_000))) {
      /* drain */
    }
    handler.effects.length = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  it('enqueues, processes and queries a job, deleting its payload at the end', async () => {
    const { id } = await enqueue({ text: SECRET_CONTENT });
    expect(await status(id)).toMatchObject({ status: 'queued', attempts: 0, type: 'test.sample' });
    expect(await worker.runOnce()).toBe(true);
    const done = await status(id);
    expect(done).toMatchObject({
      status: 'succeeded',
      attempts: 1,
      result: { characters: SECRET_CONTENT.length },
      errorCode: null,
    });
    expect(JSON.stringify(done)).not.toContain(SECRET_CONTENT);
    const row = await database.client.query<{ payload: unknown }>('select payload from jobs where id = $1', [id]);
    expect(row.rows[0]!.payload).toBeNull();
    expect(handler.effects).toEqual([SECRET_CONTENT]);
  });

  it('retries retryable failures with backoff, then succeeds', async () => {
    handler.failuresLeft = 1;
    const { id } = await enqueue({ text: 'flaky', mode: 'flaky' });
    await worker.runOnce();
    expect(await status(id)).toMatchObject({ status: 'queued', attempts: 1, errorCode: 'upstream_unavailable' });
    expect(await worker.runOnce()).toBe(false); // not due yet (backoff)
    await worker.runOnce(later(5_000));
    expect(await status(id)).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('reaches a visible terminal state with safe diagnostics', async () => {
    const permanent = await enqueue({ text: 'x', mode: 'permanent' });
    const crash = await enqueue({ text: SECRET_CONTENT, mode: 'crash' });
    handler.failuresLeft = 5;
    const exhausted = await enqueue({ text: 'x', mode: 'flaky', maxAttempts: 2 });
    for (let i = 0; i < 6; i++) await worker.runOnce(later(i * 10_000));
    expect(await status(permanent.id)).toMatchObject({ status: 'failed', errorCode: 'unsupported_input', attempts: 1 });
    const crashed = await status(crash.id);
    expect(crashed).toMatchObject({ status: 'failed', errorCode: 'handler_error' });
    expect(JSON.stringify(crashed)).not.toContain(SECRET_CONTENT);
    expect(await status(exhausted.id)).toMatchObject({
      status: 'failed',
      errorCode: 'upstream_unavailable',
      attempts: 2,
    });
    const payloads = await database.client.query<{ n: number }>(
      "select count(*)::int as n from jobs where status = 'failed' and payload is not null",
    );
    expect(payloads.rows[0]!.n).toBe(0);
  });

  it('deduplicates enqueue by idempotency key, so side effects happen once', async () => {
    const first = await enqueue({ text: 'once', key: 'doc-1:v1' });
    const second = await enqueue({ text: 'once', key: 'doc-1:v1' });
    expect(second).toEqual({ id: first.id, created: false });
    await worker.runOnce();
    await worker.runOnce();
    expect(handler.effects).toEqual(['once']);
    // The same key in another customer's scope is a separate job.
    const other = await enqueue({ text: 'once', key: 'doc-1:v1' }, as(seeded.keys.full, 'cust-b'));
    expect(other.id).not.toBe(first.id);
  });

  it('denies cross-tenant job and result access', async () => {
    const { id } = await enqueue({ text: 'mine' });
    await worker.runOnce();
    for (const headers of [
      as(seeded.keys.full, 'cust-b'),
      as(seeded.keys.full, 'cust-a-child'),
      as(seeded.keys.full),
      as(seeded.keys.otherProduct),
    ]) {
      await http().get(`/v1/jobs/${id}`).set(headers).expect(404);
      await http().post(`/v1/jobs/${id}/cancel`).set(headers).expect(404);
      const list = await http().get('/v1/jobs').set(headers).expect(200);
      expect((list.body as { jobs: { id: string }[] }).jobs.map((j) => j.id)).not.toContain(id);
    }
    await http().get(`/v1/jobs/${id}`).set(limitedKeyHeaders(seeded)).expect(403);
  });

  it('cancels queued jobs immediately and running jobs through the signal', async () => {
    const queued = await enqueue({ text: SECRET_CONTENT });
    expect((await http().post(`/v1/jobs/${queued.id}/cancel`).set(A()).expect(200)).body).toMatchObject({
      status: 'cancelled',
    });
    expect(await worker.runOnce()).toBe(false);

    const running = await enqueue({ text: 'x', mode: 'hang', timeoutMs: 20_000 });
    const processing = worker.runOnce();
    await new Promise((r) => setTimeout(r, 100));
    await http().post(`/v1/jobs/${running.id}/cancel`).set(A()).expect(200);
    await processing;
    expect(await status(running.id)).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' });
  });

  it('times out hanging jobs and retries them within bounds', async () => {
    const { id } = await enqueue({ text: 'x', mode: 'hang', timeoutMs: 1_000, maxAttempts: 1 });
    const started = Date.now();
    await worker.runOnce();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await status(id)).toMatchObject({ status: 'failed', errorCode: 'timeout' });
  });

  it('re-validates the enqueuer context at execution', async () => {
    const issued = await app.get(ApiKeyRepository).issue(trustedProductScope('p1'), {
      name: 'job-key',
      scopes: ['jobs:manage', 'jobs:read'],
      expiresAt: null,
      allowedCustomerTenantIds: null,
      allowedResourceTypes: null,
    });
    const { id } = await enqueue({ text: 'x' }, as(issued.plaintext, 'cust-a'));
    await app.get(ApiKeyRepository).revoke(trustedProductScope('p1'), issued.key.keyId);
    await worker.runOnce();
    expect(await status(id)).toMatchObject({ status: 'failed', errorCode: 'context_rejected:credential_unusable' });
    expect(handler.effects).toEqual([]);
  });

  it('reclaims jobs whose worker lease expired', async () => {
    const { id } = await enqueue({ text: 'reclaimed' });
    await database.client.query(
      "update jobs set status = 'running', attempts = 1, locked_by = 'dead-worker', locked_until = now() - interval '1 minute' where id = $1",
      [id],
    );
    await worker.runOnce(later(60_000));
    await worker.runOnce(later(60_000));
    expect(await status(id)).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('caps payload size at enqueue', async () => {
    const res = await http()
      .post('/v1/test-jobs')
      .set(A())
      .send({ text: 'x'.repeat(5_000) })
      .expect(413);
    expect(res.body.error.code).toBe('payload_too_large');
    expect(JSON.stringify(res.body)).not.toContain('xxxx');
  });

  it('never logs job payloads', () => {
    expect(logged.length).toBeGreaterThan(0);
    expect(inspect(logged, { depth: 10 })).not.toContain(SECRET_CONTENT);
  });
});
