import { Logger } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DocumentRepository } from '../src/capabilities/retrieval/document.repository.js';
import { PgVectorStore } from '../src/capabilities/retrieval/pgvector-store.js';
import { JobWorker } from '../src/jobs/index.js';
import { trustedProductScope } from '../src/tenancy/index.js';
import { createTestApp } from './support/create-test-app.js';
import { type TestDatabase } from './support/database.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

const MARKER = 'Dummy lifecycle text RACE-CANARY-0001.';

// Deleting a document must leave no retrievable chunk behind even when the DELETE lands between
// the ingest job's last "is this submission still current?" check and its write.
describe('Retrieval deletion racing an ingest job (e2e)', () => {
  let app: NestFastifyApplication;
  let database: TestDatabase;
  let seeded: SeededTenancy;
  const headers = () => ({ authorization: `Bearer ${seeded.keys.full}`, 'x-customer-tenant-id': 'cust-a' });
  const http = () => request(app.getHttpServer());
  const count = async (table: string, documentId: string) =>
    (
      await database.client.query<{ n: number }>(`select count(*)::int as n from ${table} where document_id = $1`, [
        documentId,
      ])
    ).rows[0]!.n;

  beforeAll(async () => {
    for (const level of ['log', 'error', 'warn'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    ({ app, database } = await createTestApp());
    seeded = await seedTenancy(app);
    await http()
      .post('/v1/credentials')
      .set(headers())
      .send({ provider: 'openai', apiKey: 'sk-test-fake-race-0000' })
      .expect(201);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  it('writes nothing when a DELETE commits after the final currency check', async () => {
    await http()
      .post('/v1/retrieval/documents')
      .set(headers())
      .send({ documentId: 'doc-race', version: 'v1', content: { type: 'text', text: MARKER } })
      .expect(202);

    // Deterministic schedule: the owner's DELETE completes right after the handler's second
    // (final) isCurrent() call returns true, i.e. just before the chunk write.
    const documents = app.get(DocumentRepository, { strict: false });
    const original = documents.isCurrent.bind(documents);
    let calls = 0;
    let deleteStatus = 0;
    documents.isCurrent = async (scope, submission) => {
      const current = await original(scope, submission);
      calls += 1;
      if (calls === 2) deleteStatus = (await http().delete('/v1/retrieval/documents/doc-race').set(headers())).status;
      return current;
    };
    const worker = app.get(JobWorker);
    while (await worker.runOnce()) {
      // drain
    }
    documents.isCurrent = original;

    expect(calls).toBe(2);
    expect(deleteStatus).toBe(204);
    await http().get('/v1/retrieval/documents/doc-race').set(headers()).expect(404);
    const query = await http().post('/v1/retrieval/query').set(headers()).send({ query: MARKER }).expect(200);
    expect((query.body as { chunks: unknown[] }).chunks).toEqual([]);
    expect(await count('retrieval_chunks', 'doc-race')).toBe(0);
    expect(await count('retrieval_documents', 'doc-race')).toBe(0);
  });

  it('refuses to write chunks for a submission that is no longer the document row', async () => {
    const product = { authorization: `Bearer ${seeded.keys.full}` };
    await http()
      .post('/v1/credentials')
      .set(product)
      .send({ provider: 'openai', apiKey: 'sk-test-fake-race-product-0000' })
      .expect(201);
    await http()
      .post('/v1/retrieval/documents')
      .set(product)
      .send({ documentId: 'doc-stale', version: 'v2', content: { type: 'text', text: 'current version' } })
      .expect(202);
    const store = app.get(PgVectorStore, { strict: false });
    const stale = { version: 'v1', contentHash: 'not-the-current-hash' };
    const chunk = {
      documentId: 'doc-stale',
      version: 'v1',
      contentHash: 'not-the-current-hash',
      chunkIndex: 0,
      startOffset: 0,
      endOffset: 5,
      text: 'stale',
      embedding: [0.1, 0.2],
      embeddingModel: 'test/embed',
      chunkerVersion: 'test',
    };
    expect(await store.replaceDocument(trustedProductScope('p1'), 'doc-stale', stale, [chunk])).toBe(false);
    expect(await count('retrieval_chunks', 'doc-stale')).toBe(0);
  });
});
