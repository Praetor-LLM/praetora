import { Logger } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { JobWorker } from '../src/jobs/index.js';
import { createTestApp } from './support/create-test-app.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

// One product must not be able to fill the shared queue and jobs table with content.
describe('Per-product job backlog cap (e2e)', () => {
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  let worker: JobWorker;
  const as = (key: string, customer: string) => ({ authorization: `Bearer ${key}`, 'x-customer-tenant-id': customer });
  const a = () => as(seeded.keys.full, 'cust-a');
  const x = () => as(seeded.keys.otherProduct, 'cust-x');
  const http = () => request(app.getHttpServer());
  const ingest = (headers: Record<string, string>, documentId: string) =>
    http()
      .post('/v1/retrieval/documents')
      .set(headers)
      .send({ documentId, version: 'v1', content: { type: 'text', text: `dummy ${documentId}` } });
  const drain = async () => {
    while (await worker.runOnce()) {
      // run every queued job
    }
  };

  beforeAll(async () => {
    for (const level of ['log', 'error', 'warn'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    ({ app } = await createTestApp({ env: { JOBS_MAX_QUEUED_PER_PRODUCT: '4' } }));
    seeded = await seedTenancy(app);
    worker = app.get(JobWorker);
    await http()
      .post('/v1/credentials')
      .set(a())
      .send({ provider: 'openai', apiKey: 'sk-test-fake-a-0000' })
      .expect(201);
    await http()
      .post('/v1/credentials')
      .set(x())
      .send({ provider: 'openai', apiKey: 'sk-test-fake-x-0000' })
      .expect(201);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  it('rejects enqueue past the cap with 429, spares other products, and recovers after the queue drains', async () => {
    for (let i = 0; i < 4; i++) await ingest(a(), `cap-${i}`).expect(202);
    const rejected = await ingest(a(), 'cap-over').expect(429);
    expect((rejected.body as { error: { code: string; retryable?: boolean } }).error).toMatchObject({
      code: 'job_backlog_exceeded',
      retryable: true,
    });
    expect(rejected.headers['retry-after']).toBeDefined();
    // A rejected submission must not leave a document stuck 'processing' with no job: it is marked
    // failed, so resubmitting it later is accepted as a retry.
    const rejectedDoc = await http().get('/v1/retrieval/documents/cap-over').set(a()).expect(200);
    expect((rejectedDoc.body as { status: string; errorCode: string }).status).toBe('failed');
    await ingest(x(), 'cap-x').expect(202);
    await drain();
    await ingest(a(), 'cap-after').expect(202);
    await ingest(a(), 'cap-over').expect(202); // the rejected document can be resubmitted
    await drain();
    const retried = await http().get('/v1/retrieval/documents/cap-over').set(a()).expect(200);
    expect((retried.body as { status: string }).status).toBe('ready');
  });
});
