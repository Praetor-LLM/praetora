import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type FakeGatewayAdapter, GATEWAY_ADAPTER } from '../src/gateway/index.js';
import { JobWorker } from '../src/jobs/index.js';
import { createTestApp } from './support/create-test-app.js';
import { dumpAllRows, type TestDatabase } from './support/database.js';
import { settle } from './support/settle.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

const PARAGRAPH_A =
  'The refund policy allows returns within thirty days of purchase when the item is unused and in its original packaging.';
const PARAGRAPH_B =
  'Support is available on weekdays between nine and five, excluding public holidays in the customer region.';
const SECRET_B = 'Customer B internal pricing memo: discount code ZETA-77 applies to enterprise renewals only.';

interface DocView {
  documentId: string;
  version: string;
  status: string;
  chunkCount: number;
  stale: boolean;
  embeddingModel: string | null;
  errorCode: string | null;
}
interface QueryView {
  embeddingModel: string;
  chunks: { ref: number; documentId: string; version: string; chunkIndex: number; score: number; text: string }[];
}

describe('Embeddings and tenant-isolated RAG (e2e)', () => {
  let app: NestFastifyApplication;
  let database: TestDatabase;
  let seeded: SeededTenancy;
  let worker: JobWorker;
  let gateway: FakeGatewayAdapter;
  const logged: unknown[] = [];

  const as = (key: string, customer?: string, resource?: string) => ({
    authorization: `Bearer ${key}`,
    ...(customer !== undefined && { 'x-customer-tenant-id': customer }),
    ...(resource !== undefined && { 'x-resource-type': 'collection', 'x-resource-id': resource }),
  });
  const http = () => request(app.getHttpServer());
  const A = () => as(seeded.keys.full, 'cust-a');
  const B = () => as(seeded.keys.full, 'cust-b');
  const ingest = (headers: Record<string, string>, documentId: string, version: string, text: string) =>
    http()
      .post('/v1/retrieval/documents')
      .set(headers)
      .send({ documentId, version, content: { type: 'text', text } });
  const drain = async () => {
    while (await worker.runOnce()) {
      /* process all due jobs */
    }
  };
  const doc = async (headers: Record<string, string>, id: string) =>
    (await http().get(`/v1/retrieval/documents/${id}`).set(headers).expect(200)).body as DocView;
  const query = async (headers: Record<string, string>, q: string, extra: object = {}) =>
    (
      await http()
        .post('/v1/retrieval/query')
        .set(headers)
        .send({ query: q, ...extra })
        .expect(200)
    ).body as QueryView;

  beforeAll(async () => {
    for (const level of ['log', 'error', 'warn'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    ({ app, database } = await createTestApp({ env: { RETRIEVAL_MAX_CONTENT_BYTES: '20000' } }));
    seeded = await seedTenancy(app);
    worker = app.get(JobWorker);
    gateway = app.get<FakeGatewayAdapter>(GATEWAY_ADAPTER);
    for (const customer of ['cust-a', 'cust-b']) {
      await http()
        .post('/v1/credentials')
        .set(as(seeded.keys.full, customer))
        .send({ provider: 'openai', apiKey: `sk-test-fake-${customer}-0000` })
        .expect(201);
    }
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  it('ingests, embeds, queries and cites a document end to end', async () => {
    const res = await ingest(A(), 'handbook', 'v1', `${PARAGRAPH_A}\n\n${PARAGRAPH_B}`).expect(202);
    expect(res.body).toMatchObject({ documentId: 'handbook', version: 'v1', status: 'processing', skipped: false });
    expect(await doc(A(), 'handbook')).toMatchObject({ status: 'processing' });
    await drain();
    expect(await doc(A(), 'handbook')).toMatchObject({
      status: 'ready',
      chunkCount: 1,
      embeddingModel: 'openai/text-embedding-3-small',
      stale: false,
    });

    const result = await query(A(), `${PARAGRAPH_A}\n\n${PARAGRAPH_B}`);
    expect(result.embeddingModel).toBe('openai/text-embedding-3-small');
    expect(result.chunks[0]).toMatchObject({ ref: 1, documentId: 'handbook', version: 'v1', chunkIndex: 0 });
    expect(result.chunks[0]!.score).toBeCloseTo(1, 5);

    const answer = await http()
      .post('/v1/retrieval/answer')
      .set(A())
      .send({ question: 'What is the refund window?' })
      .expect(200);
    expect(answer.body.answer).toEqual(expect.any(String));
    expect(answer.body.citations[0]).toMatchObject({ documentId: 'handbook', ref: 1 });
    const generation = gateway.calls.at(-1)!;
    expect(generation.request.operation).toBe('chat');
    const userMessage = generation.request.operation === 'chat' ? generation.request.input.messages[1]!.content : '';
    expect(userMessage).toContain('<source ref="1">');

    // Ingest, query and answer traffic (embeddings + generation) adds up in the usage summary.
    await settle(app);
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const to = new Date(Date.now() + 3_600_000).toISOString();
    const usage = (await http().get('/v1/usage/summary').query({ from, to }).set(A()).expect(200)).body.rows[0] as {
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
    };
    expect(usage.inputTokens).toBeGreaterThan(0);
    expect(usage.totalTokens).toBe(usage.inputTokens + usage.outputTokens);
  });

  it('skips an identical resubmission without re-embedding', async () => {
    const embedCalls = gateway.calls.filter((c) => c.request.operation === 'embedding').length;
    const res = await ingest(A(), 'handbook', 'v1', `${PARAGRAPH_A}\n\n${PARAGRAPH_B}`).expect(202);
    expect(res.body).toMatchObject({ status: 'ready', skipped: true });
    await drain();
    expect(gateway.calls.filter((c) => c.request.operation === 'embedding').length).toBe(embedCalls);
    // Same version with different content is a conflict, not a silent overwrite.
    await ingest(A(), 'handbook', 'v1', 'different').expect(409, /version_conflict/);
  });

  it('replaces a document’s chunks when a new version is submitted', async () => {
    await ingest(A(), 'handbook', 'v2', PARAGRAPH_B).expect(202);
    await drain();
    expect(await doc(A(), 'handbook')).toMatchObject({ version: 'v2', status: 'ready', chunkCount: 1 });
    const result = await query(A(), PARAGRAPH_B);
    expect(result.chunks.map((c) => c.version)).toEqual(['v2']);
    const rows = await database.client.query<{ n: number }>(
      "select count(*)::int as n from retrieval_chunks where document_id = 'handbook' and customer_tenant_id = 'cust-a'",
    );
    expect(rows.rows[0]!.n).toBe(1);
  });

  it('never retrieves or cites another tenant’s chunks', async () => {
    await ingest(B(), 'pricing', 'v1', SECRET_B).expect(202);
    // Same document ID under cust-a's resource scope and the product level: separate documents.
    await ingest(as(seeded.keys.full, 'cust-a', 'c1'), 'pricing', 'v1', 'Collection notes for cust-a.').expect(202);
    await drain();

    // Callers without their own credential get 422 for the query embedding; either way, nothing leaks.
    for (const headers of [
      A(),
      as(seeded.keys.full, 'cust-a', 'c1'),
      as(seeded.keys.full, 'cust-a-child'),
      as(seeded.keys.full),
    ]) {
      const result = await http().post('/v1/retrieval/query').set(headers).send({ query: SECRET_B, topK: 20 });
      expect([200, 422]).toContain(result.status);
      expect(JSON.stringify(result.body)).not.toContain('ZETA-77');
      const answer = await http().post('/v1/retrieval/answer').set(headers).send({ question: SECRET_B, topK: 20 });
      expect([200, 422]).toContain(answer.status);
      expect(JSON.stringify(answer.body)).not.toContain('ZETA-77');
    }
    const own = await query(B(), SECRET_B);
    expect(own.chunks[0]!.text).toContain('ZETA-77');
    await http().get('/v1/retrieval/documents/pricing').set(as(seeded.keys.otherProduct)).expect(404);
    const listA = await http().get('/v1/retrieval/documents').set(A()).expect(200);
    expect((listA.body as { documents: DocView[] }).documents.map((d) => d.documentId)).toEqual(['handbook']);
  });

  it('deletes by document ID within the caller’s scope only', async () => {
    await http().delete('/v1/retrieval/documents/pricing').set(A()).expect(404);
    await http().delete('/v1/retrieval/documents/pricing').set(as(seeded.keys.otherProduct)).expect(404);
    expect((await query(B(), SECRET_B)).chunks).toHaveLength(1);

    await http().delete('/v1/retrieval/documents/pricing').set(B()).expect(204);
    expect((await query(B(), SECRET_B)).chunks).toHaveLength(0);
    await http().get('/v1/retrieval/documents/pricing').set(B()).expect(404);
    // cust-a's collection document with the same ID is untouched.
    expect(await doc(as(seeded.keys.full, 'cust-a', 'c1'), 'pricing')).toMatchObject({ status: 'ready' });
  });

  it('enforces the inline size limit with 413 and stores no original file', async () => {
    const big = 'x'.repeat(20_001);
    const tooBig = await ingest(A(), 'big', 'v1', big).expect(413);
    expect(tooBig.body.error.code).toBe('payload_too_large');
    const file = Buffer.from(`# Title\n\n${PARAGRAPH_A}`).toString('base64');
    await http()
      .post('/v1/retrieval/documents')
      .set(A())
      .send({ documentId: 'md-doc', version: '1', content: { type: 'file', mediaType: 'text/markdown', base64: file } })
      .expect(202);
    await http()
      .post('/v1/retrieval/documents')
      .set(A())
      .send({
        documentId: 'pdf-doc',
        version: '1',
        content: { type: 'file', mediaType: 'application/pdf', base64: 'JVBERi0=' },
      })
      .expect(415);
    await drain();
    expect(await doc(A(), 'md-doc')).toMatchObject({ status: 'ready' });
    const dump = await dumpAllRows(database);
    expect(dump).not.toContain(file); // the base64 original is never persisted
    const payloads = await database.client.query<{ n: number }>(
      "select count(*)::int as n from jobs where payload is not null and status not in ('queued', 'running')",
    );
    expect(payloads.rows[0]!.n).toBe(0);
  });

  it('marks chunks embedded with an outdated model as stale', async () => {
    await http()
      .put('/v1/model-policy')
      .set(A())
      .send({ defaultModels: { embeddings: 'openai/text-embedding-3-large' } })
      .expect(200);
    expect(await doc(A(), 'handbook')).toMatchObject({ stale: true, embeddingModel: 'openai/text-embedding-3-small' });
    // Queries use the current model: old vectors are not compared across models.
    expect((await query(A(), PARAGRAPH_B)).chunks).toHaveLength(0);
    await http().put('/v1/model-policy').set(A()).send({}).expect(200);
  });

  it('records failed ingestion visibly when embeddings are unavailable', async () => {
    await ingest(as(seeded.keys.full), 'product-doc', 'v1', PARAGRAPH_A).expect(202); // product has no credential
    await drain();
    expect(await doc(as(seeded.keys.full), 'product-doc')).toMatchObject({
      status: 'failed',
      errorCode: 'credential_unavailable',
    });
  });

  it('requires document scopes and keeps content out of logs', async () => {
    await http().post('/v1/retrieval/query').set(as(seeded.keys.limited, 'cust-a')).send({ query: 'x' }).expect(403);
    await ingest(as(seeded.keys.limited, 'cust-a', 'c1'), 'd', 'v1', 'x').expect(403);
    const rendered = inspect(logged, { depth: 10 });
    expect(rendered).not.toContain('ZETA-77');
    expect(rendered).not.toContain('refund policy');
  });
});
