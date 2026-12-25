import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PAGE_NETWORK } from '../../src/capabilities/web/index.js';
import {
  type FakeGatewayAdapter,
  type FakeSearchAdapter,
  GATEWAY_ADAPTER,
  SEARCH_ADAPTER,
} from '../../src/gateway/index.js';
import { JobWorker } from '../../src/jobs/index.js';
import { createTestApp } from '../support/create-test-app.js';
import { type TestDatabase } from '../support/database.js';
import { html, startWebStub, type WebStub } from '../support/web-stub-server.js';
import { seedTenancy, type SeededTenancy } from '../support/tenancy-fixtures.js';

// Security test matrix S4: one canary provider key and one canary piece of customer content go
// through every feature (credentials, prompts, inference with retries and failures, structured
// output, jobs, retrieval, usage, audit). Afterwards they must not appear in logs, spans or
// error responses; the key must appear nowhere in the database, and content only where it is
// meant to be stored (prompt templates and retrieval chunks).
const CANARY_KEY = 'sk-test-fake-CANARY-KEY-31337';
const CANARY_CONTENT = 'CANARY-CONTENT-end-user-personal-data';
// Tables that store product-authored content by design. policy_snapshots carries the compiled
// prompt templates of prompt_versions (ADR 0023).
const CONTENT_TABLES = new Set(['retrieval_chunks', 'prompt_versions', 'policy_snapshots']);

describe('Canary sweep: secrets and content never leak (security)', () => {
  const spans = new InMemorySpanExporter();
  let app: NestFastifyApplication;
  let database: TestDatabase;
  let seeded: SeededTenancy;
  let web: WebStub;
  const logged: unknown[] = [];
  const responses: unknown[] = [];

  const A = () => ({ authorization: `Bearer ${seeded.keys.full}`, 'x-customer-tenant-id': 'cust-a' });
  const http = () => request(app.getHttpServer());
  const call = async (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
    const res = await http()
      [method](path)
      .set(A())
      .send(body ?? {});
    responses.push({ status: res.status, body: res.body as unknown, headers: res.headers });
    return res;
  };

  beforeAll(async () => {
    web = await startWebStub();
    new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }).register();
    for (const level of ['log', 'error', 'warn', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    ({ app, database } = await createTestApp({
      env: { AI_RETRY_BASE_DELAY_MS: '1' },
      overrides: [{ token: PAGE_NETWORK, value: web.network }],
    }));
    seeded = await seedTenancy(app);
    const gateway = app.get<FakeGatewayAdapter>(GATEWAY_ADAPTER);
    const worker = app.get(JobWorker);

    // Credentials: create, failed rotation, rotation, read.
    const cred = await call('post', '/v1/credentials', { provider: 'openai', apiKey: CANARY_KEY });
    const id = (cred.body as { id: string }).id;
    await call('post', `/v1/credentials/${id}/rotate`, { apiKey: `${CANARY_KEY}-short space` });
    await call('post', `/v1/credentials/${id}/rotate`, { apiKey: `${CANARY_KEY}-rotated` });
    await call('get', `/v1/credentials/${id}`);
    // Prompts with the canary as template and variable content.
    await call('post', '/v1/prompts', {
      name: 'canary',
      capability: 'text.generate',
      messages: [{ role: 'user', content: `Context: ${CANARY_CONTENT}. Text: {{text}}` }],
      variables: [{ name: 'text' }],
      activate: true,
    });
    await call('post', '/v1/ai/invoke', {
      capability: 'text.generate',
      prompt: { name: 'canary', version: 1, variables: { text: CANARY_CONTENT } },
    });
    // Inference failures: retries, malformed output, validation errors echoing input.
    gateway.failNext('openai/gpt-4o-mini', 'provider_transient', { times: 2 });
    await call('post', '/v1/ai/invoke', {
      capability: 'text.generate',
      input: { messages: [{ role: 'user', content: CANARY_CONTENT }] },
    });
    await call('post', '/v1/ai/invoke', {
      capability: 'text.generate',
      input: { messages: [{ role: 'user', content: CANARY_CONTENT }] },
      responseFormat: {
        type: 'json_schema',
        name: 'r',
        schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
      },
    });
    await call('post', '/v1/ai/invoke', {
      capability: 'text.generate',
      input: { messages: [{ role: 'robot', content: CANARY_CONTENT }] },
    });
    await call('post', '/v1/ai/invoke', { capability: 'text.generate', model: CANARY_CONTENT, input: {} });
    // Retrieval: ingest, query, answer, oversized and conflicting submissions.
    await call('post', '/v1/retrieval/documents', {
      documentId: 'canary-doc',
      version: 'v1',
      content: { type: 'text', text: CANARY_CONTENT },
    });
    while (await worker.runOnce()) {
      /* drain */
    }
    await call('post', '/v1/retrieval/query', { query: CANARY_CONTENT });
    await call('post', '/v1/retrieval/answer', { question: CANARY_CONTENT });
    await call('post', '/v1/retrieval/documents', {
      documentId: 'canary-doc',
      version: 'v1',
      content: { type: 'text', text: `${CANARY_CONTENT}!` },
    });
    // Web: the canary as query, URL, page text, question and rejected input.
    await call('post', '/v1/credentials', { provider: 'brave', apiKey: CANARY_KEY });
    const search = app.get<FakeSearchAdapter>(SEARCH_ADAPTER);
    const pageUrl = `http://site.example/${CANARY_CONTENT}`;
    search.hits = [{ url: pageUrl, title: CANARY_CONTENT, snippet: CANARY_CONTENT, publishedDate: null }];
    web.pages.set(`site.example/${CANARY_CONTENT}`, html(`<title>${CANARY_CONTENT}</title><p>${CANARY_CONTENT}</p>`));
    const succeeded = [
      await call('post', '/v1/web/search', { query: CANARY_CONTENT }),
      await call('post', '/v1/web/fetch', { urls: [pageUrl, `http://site.example/missing-${CANARY_CONTENT}`] }),
      await call('post', '/v1/web/answer', { question: CANARY_CONTENT }),
    ];
    expect(succeeded.map((r) => r.status)).toEqual([200, 200, 200]);
    search.failNext('provider_permanent');
    await call('post', '/v1/web/search', { query: CANARY_CONTENT });
    await call('post', '/v1/web/search', { query: 'q', includeDomains: [CANARY_CONTENT + '/x'] });
    await call('post', '/v1/web/fetch', { urls: [`ftp://${CANARY_CONTENT}`] });
    // Reads that list stored data.
    await call('get', '/v1/usage/requests');
    await call('get', '/v1/audit-events');
    await call('get', '/v1/jobs');
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    await web.close();
  });

  it('keeps the provider key out of every log line, span, response and table', async () => {
    const rendered = [
      inspect(logged, { depth: 12 }),
      JSON.stringify(spans.getFinishedSpans().map((s) => [s.name, s.attributes, s.events, s.status])),
      JSON.stringify(responses),
    ];
    for (const text of rendered) expect(text).not.toContain('CANARY-KEY');
    const tables = await database.client.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public'",
    );
    for (const { tablename } of tables.rows) {
      const rows = await database.client.query(`select * from "${tablename}"`);
      expect(JSON.stringify(rows.rows), tablename).not.toContain('CANARY-KEY');
    }
  });

  it('keeps customer content out of logs, spans, error responses and non-content tables', async () => {
    expect(inspect(logged, { depth: 12 })).not.toContain(CANARY_CONTENT);
    expect(
      JSON.stringify(spans.getFinishedSpans().map((s) => [s.name, s.attributes, s.events, s.status])),
    ).not.toContain(CANARY_CONTENT);
    const errors = responses.filter((r) => (r as { status: number }).status >= 400);
    expect(errors.length).toBeGreaterThan(3);
    expect(JSON.stringify(errors)).not.toContain(CANARY_CONTENT);
    const tables = await database.client.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public'",
    );
    for (const { tablename } of tables.rows) {
      if (CONTENT_TABLES.has(tablename)) continue;
      const rows = await database.client.query(`select * from "${tablename}"`);
      expect(JSON.stringify(rows.rows), tablename).not.toContain(CANARY_CONTENT);
    }
  });
});
