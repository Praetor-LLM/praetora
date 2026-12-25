import {
  type Attributes,
  type Counter,
  type Histogram,
  type UpDownCounter,
  type MeterProvider,
  type ObservableResult,
  metrics,
  type Span,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';

// Platform telemetry facade (ADR 0008). Spans and metrics carry only allowlisted,
// non-sensitive attributes: IDs, codes, model/provider names, counts and durations. Never
// prompts, documents, outputs, keys, headers or end-user data. Everything here is a no-op until
// the OpenTelemetry SDK is started (otel-sdk.ts), so tests and local runs need no collector.

export const TRACER_NAME = 'praetor-llm';

// Attribute keys that may appear on spans. Anything else is dropped by safeAttributes().
export const SPAN_ATTRIBUTES = [
  'ai.request_id',
  'ai.correlation_id',
  'ai.capability',
  'ai.capability_version',
  'ai.prompt_name',
  'ai.prompt_version',
  'ai.model',
  'ai.provider',
  'ai.attempt',
  'ai.attempts',
  'ai.outcome',
  'ai.retry',
  'ai.fallback',
  'ai.provider_request_id',
  'ai.input_tokens',
  'ai.output_tokens',
  'ai.usage_source',
  'tenant.product_id',
  'tenant.customer_id',
  'job.id',
  'job.type',
  'job.state',
  'job.attempt',
  'platform.environment',
] as const;
const ALLOWED: ReadonlySet<string> = new Set(SPAN_ATTRIBUTES);
const MAX_STRING = 128;

type AttributeValue = string | number | boolean | null | undefined;

// Keeps allowlisted keys with primitive values; strings are truncated. Values are already
// identifiers or codes by construction, this is the backstop.
export function safeAttributes(input: Readonly<Record<string, AttributeValue>>): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(input)) {
    if (!ALLOWED.has(key) || value === null || value === undefined) continue;
    out[key] = typeof value === 'string' ? value.slice(0, MAX_STRING) : value;
  }
  return out;
}

// Runs `fn` inside an active span; the span records the outcome code and ends on completion.
export async function withSpan<T>(
  name: string,
  attributes: Readonly<Record<string, AttributeValue>>,
  fn: (span: Span) => Promise<T>,
  // SSE can end in an error event even when the HTTP handler resolves normally.
  failed?: (result: T) => boolean,
): Promise<T> {
  return trace
    .getTracer(TRACER_NAME)
    .startActiveSpan(name, { attributes: safeAttributes(attributes) }, async (span) => {
      try {
        const result = await fn(span);
        span.setStatus({ code: failed?.(result) ? SpanStatusCode.ERROR : SpanStatusCode.OK });
        return result;
      } catch (err: unknown) {
        const code = (err as { code?: unknown }).code;
        // Only the typed code, never the message (it may be a provider or validation message).
        span.setAttributes(safeAttributes({ 'ai.outcome': typeof code === 'string' ? code : 'error' }));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        span.end();
      }
    });
}

export function setSpanAttributes(span: Span, attributes: Readonly<Record<string, AttributeValue>>): void {
  span.setAttributes(safeAttributes(attributes));
}

interface Instruments {
  httpDuration: Histogram;
  active: UpDownCounter;
  firstText: Histogram;
  streams: Counter;
  streamRate: Histogram;
  gatewayTiming: Histogram;
  attemptDuration: Histogram;
  dbTime: Histogram;
  snapshots: Counter;
  ledgerLag: Histogram;
  exportFailures: Counter;
  aiRequests: Counter;
  aiRequestDuration: Histogram;
  aiAttempts: Counter;
  aiRetries: Counter;
  aiFallbacks: Counter;
  aiTokens: Counter;
  quotaRejections: Counter;
  credentialFailures: Counter;
  jobs: Counter;
  jobDuration: Histogram;
  dataPlaneStage: Histogram;
  dataPlaneOverhead: Histogram;
  redactions: Counter;
  redactionEntities: Counter;
  usageFlushes: Counter;
  usageQueueRejections: Counter;
  webPages: Counter;
}

// Millisecond buckets for platform overhead: the Go trigger in ADR 0023 is 10 ms at p99.
const OVERHEAD_BUCKETS_MS = [
  0.25, 0.5, 1, 2, 3, 5, 7.5, 10, 15, 25, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 15000, 20000, 30000, 60000,
  120000,
];

let cached: { provider: MeterProvider; instruments: Instruments } | undefined;

// Instruments are bound to the current global meter provider (rebuilt if the SDK starts later).
function instruments(): Instruments {
  const provider = metrics.getMeterProvider();
  if (cached?.provider === provider) return cached.instruments;
  const meter = provider.getMeter(TRACER_NAME);
  const duration = (name: string) =>
    meter.createHistogram(name, {
      unit: 'ms',
      advice: { explicitBucketBoundaries: OVERHEAD_BUCKETS_MS },
    });
  const built: Instruments = {
    httpDuration: duration('http.request.duration'),
    active: meter.createUpDownCounter('data_plane.active'),
    firstText: duration('ai.stream.first_text'),
    streams: meter.createCounter('ai.stream.ends'),
    streamRate: meter.createHistogram('ai.stream.output_rate', { unit: '{token}/s' }),
    gatewayTiming: duration('gateway.reported.duration'),
    attemptDuration: duration('ai.attempt.duration'),
    dbTime: duration('db.client.duration'),
    snapshots: meter.createCounter('snapshot.lookups'),
    ledgerLag: duration('usage.write_lag'),
    exportFailures: meter.createCounter('telemetry.export.failures'),
    aiRequests: meter.createCounter('ai.requests', { description: 'Logical AI requests by outcome' }),
    aiRequestDuration: meter.createHistogram('ai.request.duration', {
      unit: 'ms',
      description: 'Logical AI request latency',
      advice: { explicitBucketBoundaries: OVERHEAD_BUCKETS_MS },
    }),
    aiAttempts: meter.createCounter('ai.attempts', { description: 'Gateway attempts by outcome' }),
    aiRetries: meter.createCounter('ai.retries', { description: 'Same-route retries' }),
    aiFallbacks: meter.createCounter('ai.fallbacks', { description: 'Fallbacks to another model' }),
    aiTokens: meter.createCounter('ai.tokens', { description: 'Reported tokens by kind' }),
    quotaRejections: meter.createCounter('ai.quota.rejections', {
      description: 'Requests rejected by platform quotas',
    }),
    credentialFailures: meter.createCounter('credentials.failures', { description: 'Credential lifecycle failures' }),
    jobs: meter.createCounter('jobs.completed', { description: 'Jobs reaching a terminal or retry state' }),
    jobDuration: meter.createHistogram('jobs.duration', { unit: 'ms', description: 'Job execution time' }),
    dataPlaneStage: meter.createHistogram('data_plane.stage.duration', {
      unit: 'ms',
      description: 'Time per data-plane stage (auth, snapshot, quota, dispatch, redaction, gateway, backoff, usage)',
      advice: { explicitBucketBoundaries: OVERHEAD_BUCKETS_MS },
    }),
    dataPlaneOverhead: meter.createHistogram('data_plane.overhead', {
      unit: 'ms',
      description: 'Platform overhead per request: wall time minus gateway wait, redaction and retry backoff',
      advice: { explicitBucketBoundaries: OVERHEAD_BUCKETS_MS },
    }),
    redactions: meter.createCounter('ai.redactions', {
      description: 'PII redactions before the gateway, by outcome and engine (ADR 0029)',
    }),
    redactionEntities: meter.createCounter('ai.redaction.entities', {
      description: 'PII entities redacted, by entity type (counts only)',
    }),
    usageFlushes: meter.createCounter('usage.flushes', { description: 'Usage ledger batches written, by outcome' }),
    usageQueueRejections: meter.createCounter('usage.queue.rejections', {
      description: 'Requests refused because the usage queue was full',
    }),
    webPages: meter.createCounter('web.pages', { description: 'Web pages fetched, by outcome (ADR 0032)' }),
  };
  cached = { provider, instruments: built };
  return built;
}

// Metric attributes are low-cardinality: no tenant, request or user IDs (those live in the
// usage ledger and in traces).
export const platformMetrics = {
  observePool(read: () => { active: number; idle: number; waiting: number; max: number }): () => void {
    const gauge = metrics.getMeter(TRACER_NAME).createObservableGauge('db.pool');
    const collect = (result: ObservableResult) => {
      for (const [state, n] of Object.entries(read())) result.observe(n, { state });
    };
    gauge.addCallback(collect);
    return () => gauge.removeCallback(collect);
  },
  observeLedger(read: () => { depth: number; age: number }): () => void {
    const meter = metrics.getMeter(TRACER_NAME);
    const depth = meter.createObservableGauge('usage.queue.depth');
    const age = meter.createObservableGauge('usage.queue.oldest_age', { unit: 'ms' });
    const collectDepth = (result: ObservableResult) => result.observe(read().depth);
    const collectAge = (result: ObservableResult) => result.observe(read().age);
    depth.addCallback(collectDepth);
    age.addCallback(collectAge);
    return () => {
      depth.removeCallback(collectDepth);
      age.removeCallback(collectAge);
    };
  },
  http(template: string | undefined, status: number, ms: number): void {
    // Only the router's registered pattern. Never accept a raw URL here.
    instruments().httpDuration.record(ms, { route: template ?? 'unmatched', status });
  },
  active(route: 'invoke' | 'stream', delta: 1 | -1): void {
    instruments().active.add(delta, { route });
  },
  gatewayTiming(route: 'invoke' | 'stream', stage: 'overhead' | 'upstream', ms: number): void {
    instruments().gatewayTiming.record(ms, { route, stage });
  },
  firstText(ms: number): void {
    instruments().firstText.record(ms);
  },
  streamEnd(outcome: 'done' | 'error' | 'cancelled', ms: number, tokens?: number): void {
    instruments().streams.add(1, { outcome });
    if (outcome === 'done' && tokens !== undefined && ms > 0) instruments().streamRate.record((tokens * 1000) / ms);
  },
  dbTime(operation: 'acquire' | 'query', ms: number, failed: boolean): void {
    instruments().dbTime.record(ms, { operation, outcome: failed ? 'error' : 'success' });
  },
  snapshot(kind: 'api_key' | 'scope', hit: boolean): void {
    instruments().snapshots.add(1, { kind, outcome: hit ? 'hit' : 'miss' });
  },
  ledgerLag(ms: number): void {
    instruments().ledgerLag.record(Math.max(0, ms));
  },
  exportFailure(signal: 'metrics' | 'traces'): void {
    instruments().exportFailures.add(1, { signal });
  },
  aiRequest(capability: string, outcome: string, durationMs: number): void {
    instruments().aiRequests.add(1, { capability, outcome });
    instruments().aiRequestDuration.record(durationMs, { capability, outcome });
  },
  aiAttempt(
    provider: string,
    model: string,
    outcome: string,
    durationMs: number,
    tokens: { input?: number; output?: number },
  ): void {
    instruments().attemptDuration.record(durationMs, { provider, model, outcome });
    instruments().aiAttempts.add(1, { provider, model, outcome });
    if (tokens.input !== undefined) instruments().aiTokens.add(tokens.input, { provider, model, kind: 'input' });
    if (tokens.output !== undefined) instruments().aiTokens.add(tokens.output, { provider, model, kind: 'output' });
  },
  aiRetry(reason: string): void {
    instruments().aiRetries.add(1, { reason });
  },
  aiFallback(reason: string): void {
    instruments().aiFallbacks.add(1, { reason });
  },
  quotaRejection(kind: string): void {
    instruments().quotaRejections.add(1, { kind });
  },
  credentialFailure(operation: string, kind: string): void {
    instruments().credentialFailures.add(1, { operation, kind });
  },
  dataPlaneStage(route: string, stage: string, durationMs: number): void {
    instruments().dataPlaneStage.record(durationMs, { route, stage });
  },
  dataPlaneOverhead(route: string, outcome: string, durationMs: number): void {
    instruments().dataPlaneOverhead.record(durationMs, { route, outcome });
  },
  // outcome: applied | the AI error code; engine: full | rules | none. Entity types only, no values.
  redaction(outcome: string, engine: string, entities: Readonly<Record<string, number>> = {}): void {
    instruments().redactions.add(1, { outcome, engine });
    for (const [type, n] of Object.entries(entities)) instruments().redactionEntities.add(n, { entity_type: type });
  },
  usageFlush(outcome: 'success' | 'error'): void {
    instruments().usageFlushes.add(1, { outcome });
  },
  usageQueueRejection(): void {
    instruments().usageQueueRejections.add(1);
  },
  webPage(outcome: string): void {
    instruments().webPages.add(1, { outcome });
  },
  job(type: string, outcome: string, durationMs: number): void {
    instruments().jobs.add(1, { type, outcome });
    instruments().jobDuration.record(durationMs, { type, outcome });
  },
};

// For log correlation: the active span's IDs, if any.
export function activeTraceIds(): { trace_id: string; span_id: string } | Record<string, never> {
  const context = trace.getActiveSpan()?.spanContext();
  return context === undefined ? {} : { trace_id: context.traceId, span_id: context.spanId };
}
