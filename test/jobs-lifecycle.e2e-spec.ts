import { Logger } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { JobRepository, JobWorker } from '../src/jobs/index.js';
import { createTestApp } from './support/create-test-app.js';
import { type TestDatabase } from './support/database.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

const INGEST = 'retrieval.ingest';

describe('Job queue fairness, admission and cancellation (e2e)', () => {
  let app: NestFastifyApplication;
  let database: TestDatabase;
  let seeded: SeededTenancy;
  let repository: JobRepository;
  let worker: JobWorker;
  const as = (key: string, customer: string) => ({ authorization: `Bearer ${key}`, 'x-customer-tenant-id': customer });
  const a = () => as(seeded.keys.full, 'cust-a');
  const x = () => as(seeded.keys.otherProduct, 'cust-x');
  const http = () => request(app.getHttpServer());
  const ingest = (headers: Record<string, string>, documentId: string, text = `dummy ${documentId}`) =>
    http()
      .post('/v1/retrieval/documents')
      .set(headers)
      .send({ documentId, version: 'v1', content: { type: 'text', text } });
  const later = (ms: number) => new Date(Date.now() + ms);
  const jobRow = async (id: string) =>
    (
      await database.client.query<{ status: string; cancel_requested: boolean; payload: unknown }>(
        'select status, cancel_requested, payload from jobs where id = $1',
        [id],
      )
    ).rows[0]!;

  beforeAll(async () => {
    for (const level of ['log', 'error', 'warn'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    ({ app, database } = await createTestApp());
    seeded = await seedTenancy(app);
    repository = app.get(JobRepository);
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

  describe('claim order across products', () => {
    it('alternates between products even when jobs run one at a time', async () => {
      for (let i = 0; i < 3; i++) await ingest(a(), `fair-a-${i}`).expect(202);
      await ingest(x(), 'fair-x').expect(202);
      const order: string[] = [];
      const claim = repository.claim.bind(repository);
      const spy = vi.spyOn(repository, 'claim').mockImplementation(async (...args) => {
        const job = await claim(...args);
        if (job !== undefined) order.push(job.owner.productTenantId);
        return job;
      });
      while (await worker.runOnce()) {
        // one claim at a time
      }
      spy.mockRestore();
      // The other product's single job is served second, not after the whole backlog.
      expect(order).toEqual(['p1', 'p2', 'p1', 'p1']);
    });

    it('prefers the product with fewer running jobs when jobs overlap', async () => {
      for (let i = 0; i < 3; i++) await ingest(a(), `overlap-a-${i}`).expect(202);
      await ingest(x(), 'overlap-x').expect(202);
      const first = await repository.claim('w1', [INGEST]); // a running job holds one slot
      const second = await repository.claim('w2', [INGEST]); // a second worker slot
      // The product that already holds a slot yields to the one with none, whichever was served
      // last before this test.
      expect(new Set([first?.owner.productTenantId, second?.owner.productTenantId])).toEqual(new Set(['p1', 'p2']));
      // Work-conserving: with only one product left, it takes the remaining slots.
      const third = await repository.claim('w3', [INGEST]);
      expect(third?.owner.productTenantId).toBe('p1');
      for (const [id, w] of [
        [first!.id, 'w1'],
        [second!.id, 'w2'],
        [third!.id, 'w3'],
      ] as const) {
        await repository.finish(id, w, { status: 'cancelled', errorCode: 'cancelled' });
      }
      while (await worker.runOnce()) {
        // drain the rest
      }
    });
  });

  describe('cancellation always clears the payload', () => {
    const marker = 'cancel-lifecycle-marker';
    const startRunning = async (documentId: string, lockedBy: string, lockedFor: string) => {
      const res = await ingest(a(), documentId, `${marker} ${documentId}`).expect(202);
      const jobId = (res.body as { jobId: string }).jobId;
      await database.client.query(
        `update jobs set status = 'running', attempts = 1, locked_by = $2, locked_until = now() + $3::interval where id = $1`,
        [jobId, lockedBy, lockedFor],
      );
      await http().post(`/v1/jobs/${jobId}/cancel`).set(a()).expect(200);
      return jobId;
    };

    it('finishes a cancelled job whose lease expires instead of requeueing it', async () => {
      const jobId = await startRunning('cancel-lease', 'dead-worker', '1 minute');
      await worker.runOnce(later(120_000));
      const row = await jobRow(jobId);
      expect(row.status).toBe('cancelled');
      expect(row.payload).toBeNull();
    });

    it('does not requeue a cancelled job after a retryable failure', async () => {
      const jobId = await startRunning('cancel-retry', 'w-live', '1 hour');
      const requeued = await repository.retryLater(
        jobId,
        'w-live',
        new Date(Date.now() - 1_000),
        'provider_unavailable',
      );
      expect(requeued).toBe(false);
      expect((await jobRow(jobId)).status).toBe('running'); // the worker then finishes it as cancelled
      expect(await repository.finish(jobId, 'w-live', { status: 'cancelled', errorCode: 'cancelled' })).toBe(true);
      expect((await jobRow(jobId)).payload).toBeNull();
    });

    it('sweeps jobs stranded as queued with a cancel request', async () => {
      const res = await ingest(a(), 'cancel-stranded', `${marker} stranded`).expect(202);
      const jobId = (res.body as { jobId: string }).jobId;
      // The state earlier versions could leave behind: queued, cancel requested, payload retained.
      await database.client.query('update jobs set cancel_requested = true where id = $1', [jobId]);
      // The worker sweeps leases at most every 30 s of (simulated) time, so move the clock on.
      expect(await worker.runOnce(later(600_000))).toBe(false);
      const row = await jobRow(jobId);
      expect(row.status).toBe('cancelled');
      expect(row.payload).toBeNull();
    });
  });
});
