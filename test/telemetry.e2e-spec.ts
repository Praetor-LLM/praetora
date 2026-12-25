import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/index.js';
import { type FakeGatewayAdapter, GATEWAY_ADAPTER } from '../src/gateway/index.js';
import { baseLoggerOptions } from '../src/observability/logging/logger-options.js';
import { parseHeaders } from '../src/observability/telemetry/otel-sdk.js';
import { SPAN_ATTRIBUTES, withSpan } from '../src/observability/telemetry/telemetry.js';
import { createTestApp } from './support/create-test-app.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

const SECRET_PROMPT = 'private-end-user-prompt-content';
const PROVIDER_KEY = 'sk-test-fake-telemetry-7777';

describe('OpenTelemetry traces, metrics and redaction (e2e)', () => {
  const spans = new InMemorySpanExporter();
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 });
  let app: NestFastifyApplication;
  let seeded: SeededTenancy;
  let gateway: FakeGatewayAdapter;
  const http = () => request(app.getHttpServer());
  const A = () => ({
    authorization: `Bearer ${seeded.keys.full}`,
    'x-customer-tenant-id': 'cust-a',
    'x-request-id': 'consumer-req-1',
  });

  beforeAll(async () => {
    new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }).register();
    metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
    ({ app } = await createTestApp({ env: { AI_RETRY_BASE_DELAY_MS: '1' } }));
    seeded = await seedTenancy(app);
    gateway = app.get<FakeGatewayAdapter>(GATEWAY_ADAPTER);
    await http().post('/v1/credentials').set(A()).send({ provider: 'openai', apiKey: PROVIDER_KEY }).expect(201);
  });

  afterAll(async () => {
    await app.close();
  });

  it('correlates consumer request → AI request → provider attempts → gateway trace ID', async () => {
    spans.reset();
    gateway.failNext('openai/gpt-4o-mini', 'provider_transient');
    const res = await http()
      .post('/v1/ai/invoke')
      .set(A())
      .send({ capability: 'text.generate', input: { messages: [{ role: 'user', content: SECRET_PROMPT }] } })
      .expect(200);
    const requestId = res.body.requestId as string;

    const finished = spans.getFinishedSpans();
    const root = finished.find((s) => s.name === 'ai.request')!;
    const attempts = finished.filter((s) => s.name === 'ai.attempt');
    expect(root.attributes).toMatchObject({
      'ai.request_id': requestId,
      'ai.correlation_id': 'consumer-req-1',
      'ai.capability': 'text.generate',
      'ai.outcome': 'success',
      'ai.attempts': 2,
      'tenant.product_id': 'p1',
      'tenant.customer_id': 'cust-a',
    });
    expect(attempts.map((a) => a.attributes['ai.attempt'])).toEqual([1, 2]);
    for (const attempt of attempts) {
      expect(attempt.spanContext().traceId).toBe(root.spanContext().traceId);
      expect(attempt.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    }
    expect(attempts[0]!.attributes['ai.outcome']).toBe('provider_transient');
    // The gateway receives the same request ID (sent to Portkey as x-portkey-trace-id).
    expect(gateway.calls.at(-1)!.metadata.requestId).toBe(requestId);
  });

  it('emits only allowlisted span attributes and never content, keys or messages', async () => {
    await http()
      .post('/v1/ai/invoke')
      .set(A())
      .send({
        capability: 'text.generate',
        model: 'openai/gpt-9',
        input: { messages: [{ role: 'user', content: SECRET_PROMPT }] },
      })
      .expect(400);
    const allowed = new Set<string>(SPAN_ATTRIBUTES);
    for (const span of spans.getFinishedSpans()) {
      for (const key of Object.keys(span.attributes)) expect(allowed.has(key), key).toBe(true);
      const rendered = JSON.stringify({
        attributes: span.attributes,
        events: span.events,
        status: span.status,
        name: span.name,
      });
      expect(rendered).not.toContain(SECRET_PROMPT);
      expect(rendered).not.toContain(PROVIDER_KEY);
      expect(rendered).not.toContain('Bearer');
      expect(rendered).not.toContain('not available on this platform');
    }
  });

  it('records request, attempt, retry and token metrics without tenant identifiers', async () => {
    await http().get('/v1/unmatched-private-id?secret=private-query').expect(404);
    await http()
      .post('/v1/ai/stream')
      .set(A())
      .send({ capability: 'text.generate', input: { messages: [{ role: 'user', content: SECRET_PROMPT }] } })
      .expect(200);
    const stream = spans.getFinishedSpans().find((s) => s.name === 'ai.stream');
    expect(stream?.attributes).toMatchObject({
      'ai.request_id': expect.any(String),
      'ai.correlation_id': 'consumer-req-1',
      'ai.outcome': 'done',
    });
    expect(JSON.stringify(stream?.attributes)).not.toContain(SECRET_PROMPT);
    await http().post('/v1/ai/stream').expect(401);
    await reader.forceFlush();
    const exported = metricExporter.getMetrics().flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics));
    const names = new Set(exported.map((m) => m.descriptor.name));
    for (const name of [
      'ai.requests',
      'ai.request.duration',
      'ai.attempts',
      'ai.retries',
      'ai.tokens',
      'ai.attempt.duration',
      'data_plane.active',
      'ai.stream.first_text',
      'ai.stream.ends',
      'ai.stream.output_rate',
      'http.request.duration',
      'snapshot.lookups',
      'usage.queue.depth',
      'usage.queue.oldest_age',
    ]) {
      expect(names.has(name), name).toBe(true);
    }
    const tags = JSON.stringify(exported.flatMap((m) => m.dataPoints.map((d) => d.attributes)));
    for (const value of [
      SECRET_PROMPT,
      PROVIDER_KEY,
      'private-query',
      'unmatched-private-id',
      'cust-a',
      seeded.keys.full,
    ])
      expect(tags).not.toContain(value);
    const series = (name: string) => exported.find((m) => m.descriptor.name === name)!.dataPoints;
    expect(series('data_plane.active').every((d) => d.value === 0)).toBe(true);
    expect(series('ai.stream.ends')[0]!.attributes).toEqual({ outcome: 'done' });
    expect(series('ai.stream.first_text')[0]!.value).toMatchObject({ count: 1 });
    expect(series('data_plane.stage.duration')[0]!.value).toMatchObject({
      buckets: { boundaries: expect.arrayContaining([10, 20000]) },
    });
    const attributeKeys = new Set(exported.flatMap((m) => m.dataPoints.flatMap((d) => Object.keys(d.attributes))));
    for (const forbidden of ['tenant.product_id', 'tenant.customer_id', 'ai.request_id', 'actor']) {
      expect(attributeKeys.has(forbidden)).toBe(false);
    }
  });

  it('adds trace IDs to log lines and redacts secrets in logs', async () => {
    const lines: string[] = [];
    const logger = pino(baseLoggerOptions(loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'info' })), {
      write: (line: string) => lines.push(line),
    });
    await withSpan('test.span', {}, () => {
      logger.info({ authorization: `Bearer ${PROVIDER_KEY}`, apiKey: PROVIDER_KEY }, 'inside span');
      return Promise.resolve();
    });
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(lines[0]).not.toContain(PROVIDER_KEY);
  });

  it('parses exporter headers without leaking them into configuration output', () => {
    expect(parseHeaders('authorization=Basic%20abc,x-team=ai')).toEqual({ authorization: 'Basic abc', 'x-team': 'ai' });
    const config = loadConfig({
      NODE_ENV: 'test',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test',
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=secret-otel-token',
    });
    expect(JSON.stringify(config)).not.toContain('secret-otel-token');
    expect(config.telemetry.endpoint).toBe('https://otel.example.test');
  });
});
