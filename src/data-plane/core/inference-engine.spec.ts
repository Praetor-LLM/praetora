import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dataPlaneContext as context,
  fakeModel,
  InMemoryUsageLedger,
  scopeSnapshot,
} from '../../../test/support/data-plane-fixtures.js';
import { type AiError, type ModelCapability } from '../../ai/contracts/index.js';
import { FakeGatewayAdapter } from '../../gateway/index.js';
import { AdapterGatewayClient } from '../adapters/gateway-client.js';
import { type ScopeSnapshot } from '../contracts/policy-snapshot.js';
import { CapabilityRegistry } from './capability-registry.js';
import { InferenceEngine } from './inference-engine.js';
import { SnapshotUnavailableError, UsageBackpressureError } from './ports.js';

const chat = (over: Record<string, unknown> = {}) => ({
  capability: 'text.generate',
  input: { messages: [{ role: 'user', content: 'private prompt about cust-a' }] },
  ...over,
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e as AiError,
  );

describe('InferenceEngine', () => {
  let gateway: FakeGatewayAdapter;
  let ledger: InMemoryUsageLedger;
  let engine: InferenceEngine;
  let scope: ScopeSnapshot;

  beforeEach(() => {
    gateway = new FakeGatewayAdapter();
    ledger = new InMemoryUsageLedger();
    engine = new InferenceEngine(new CapabilityRegistry(), new AdapterGatewayClient(gateway), ledger, {
      maxAttempts: 3,
      maxRetriesPerRoute: 1,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
      rotationGraceMs: 60_000,
    });
    scope = scopeSnapshot();
  });

  const withModel = (name: string, capabilities?: ModelCapability[]) =>
    scopeSnapshot({ catalog: [fakeModel(name, capabilities)] });

  it('fails closed when the live policy check is unavailable', async () => {
    vi.spyOn(ledger, 'canDispatch').mockRejectedValue(new Error('private database details'));
    await expect(engine.invoke(context(), scope, chat())).rejects.toBeInstanceOf(SnapshotUnavailableError);
    expect(gateway.calls).toHaveLength(0);
  });

  describe('success', () => {
    it('returns normalized output, usage, attribution and attempt correlation', async () => {
      const response = await engine.invoke(context(), scope, chat());
      expect(response).toMatchObject({
        correlationId: 'corr-123',
        capability: { id: 'text.generate', version: 1 },
        model: { id: 'fake/echo', provider: 'fake' },
        output: { type: 'text' },
        usage: { source: 'provider_reported' },
      });
      expect(response.requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(response.attempts).toEqual([
        expect.objectContaining({ attemptNumber: 1, outcome: 'success', modelId: 'fake/echo' }),
      ]);
    });

    it('returns embeddings for text.embed', async () => {
      const response = await engine.invoke(context(), withModel('echo', ['embeddings']), {
        capability: 'text.embed',
        input: { texts: ['a', 'b'] },
      });
      expect(response.output).toMatchObject({ type: 'embeddings', dimensions: 8 });
    });

    it('returns JSON for structured output on a capable model', async () => {
      const response = await engine.invoke(
        context(),
        scope,
        chat({ responseFormat: { type: 'json_schema', name: 'reply', schema: { type: 'object' } } }),
      );
      expect(response.output.type).toBe('json');
    });

    it('enqueues exactly one versioned usage record with the payer from the snapshot', async () => {
      const response = await engine.invoke(context(), scope, chat());
      expect(ledger.records).toHaveLength(1);
      const record = ledger.records[0]!;
      expect(record).toMatchObject({
        recordVersion: 1,
        id: response.requestId,
        productTenantId: 'p1',
        customerTenantId: 'cust-a',
        apiKeyId: 'a'.repeat(24),
        status: 'succeeded',
        credentialId: 'cred-1',
        credentialMode: 'customer_byok',
        payer: 'provider_direct',
        rejectedCredentialId: null,
      });
      expect(record.requestHash).toMatch(/^[0-9a-f]{64}$/);
      expect(record.attempts).toHaveLength(1);
      expect(JSON.stringify(record)).not.toContain('private prompt');
    });
  });

  describe('trusted context', () => {
    it('builds gateway metadata only from the trusted context', async () => {
      await engine.invoke(context(), scope, chat({ metadata: { product_label: 'x' } }));
      expect(gateway.calls[0]!.metadata).toEqual({
        requestId: expect.any(String),
        correlationId: 'corr-123',
        productTenantId: 'p1',
        customerTenantId: 'cust-a',
        capability: 'text.generate@1',
        environment: 'test',
      });
      expect(JSON.stringify(gateway.calls[0]!.metadata)).not.toContain('product_label');
    });

    it('rejects identity fields in the request body before routing', async () => {
      const error = await failure(engine.invoke(context(), scope, chat({ productTenantId: 'p2' })));
      expect(error).toMatchObject({ code: 'validation' });
      expect(gateway.calls).toHaveLength(0);
      expect(ledger.records).toHaveLength(0);
    });

    it('denies callers without the capability scope', async () => {
      const error = await failure(engine.invoke(context({ scopes: ['documents:read'] }), scope, chat()));
      expect(error).toMatchObject({ code: 'policy_denied' });
      expect(gateway.calls).toHaveLength(0);
    });
  });

  describe('routing from the snapshot', () => {
    it('denies a catalog model outside the allowlist and records the request', async () => {
      scope = scopeSnapshot({
        catalog: [fakeModel('echo'), fakeModel('json')],
        allowedModelIds: ['fake/echo'],
      });
      const error = await failure(engine.invoke(context(), scope, chat({ model: 'fake/json' })));
      expect(error).toMatchObject({ code: 'policy_denied' });
      expect(gateway.calls).toHaveLength(0);
      expect(ledger.records[0]).toMatchObject({ status: 'failed', errorCode: 'policy_denied', modelId: null });
    });

    it('rejects a model that is not on the platform as validation', async () => {
      const error = await failure(engine.invoke(context(), scope, chat({ model: 'openai/gpt-4o' })));
      expect(error).toMatchObject({ code: 'validation' });
    });

    it('fails with credential_unavailable when the provider has no credential', async () => {
      const error = await failure(engine.invoke(context(), scopeSnapshot({ credentials: {} }), chat()));
      expect(error).toMatchObject({ code: 'credential_unavailable' });
      expect(gateway.calls).toHaveLength(0);
    });

    it('falls back to a policy-approved model on a transient failure', async () => {
      scope = scopeSnapshot({
        catalog: [fakeModel('error-provider_transient'), fakeModel('echo')],
        fallbacks: { chat: ['fake/echo'] },
      });
      const response = await engine.invoke(context(), scope, chat());
      expect(response.model.id).toBe('fake/echo');
      expect(response.attempts.map((a) => a.outcome)).toEqual(['provider_transient', 'provider_transient', 'success']);
    });

    it('never replaces an explicitly requested model', async () => {
      scope = scopeSnapshot({
        catalog: [fakeModel('error-provider_transient'), fakeModel('echo')],
        fallbacks: { chat: ['fake/echo'] },
      });
      const error = await failure(engine.invoke(context(), scope, chat({ model: 'fake/error-provider_transient' })));
      expect(error).toMatchObject({ code: 'provider_transient' });
      expect(gateway.calls.every((c) => c.route.model.id === 'fake/error-provider_transient')).toBe(true);
    });

    it('records a rejected credential for the control plane', async () => {
      const error = await failure(engine.invoke(context(), withModel('error-invalid_credential'), chat()));
      expect(error).toMatchObject({ code: 'invalid_credential' });
      expect(ledger.records[0]).toMatchObject({
        rejectedCredentialId: 'cred-1',
        rejectedCredentialOwnerCustomerId: 'cust-a',
      });
    });
  });

  describe('validation before invocation', () => {
    it.each<[string, Record<string, unknown>]>([
      ['unknown capability', { capability: 'image.generate' }],
      ['unknown version', { capabilityVersion: 9 }],
      ['invalid input', { input: { messages: [] } }],
      [
        'structured output on embeddings',
        {
          capability: 'text.embed',
          input: { texts: ['a'] },
          responseFormat: { type: 'json_schema', name: 'x', schema: {} },
        },
      ],
    ])('rejects %s', async (_label, over) => {
      const error = await failure(engine.invoke(context(), scope, chat(over)));
      expect(error).toMatchObject({ code: 'validation' });
      expect(gateway.calls).toHaveLength(0);
    });

    it('rejects a parameter the model does not support before the provider call', async () => {
      const noTemp = scopeSnapshot({
        catalog: [{ ...fakeModel('echo'), unsupportedParameters: ['temperature' as const] }],
      });
      const withTemp = chat({ input: { messages: [{ role: 'user', content: 'hi' }], temperature: 0.2 } });
      const error = await failure(engine.invoke(context(), noTemp, withTemp));
      expect(error).toMatchObject({ code: 'validation', message: expect.stringContaining('temperature') });
      expect(gateway.calls).toHaveLength(0);
      // Without the parameter the same model is accepted.
      await expect(engine.invoke(context(), noTemp, chat())).resolves.toBeDefined();
      // A model that accepts it still receives it.
      await expect(engine.invoke(context(), scope, withTemp)).resolves.toBeDefined();
    });

    it('refuses image and document input a model cannot take, and forwards it when it can (ADR 0026)', async () => {
      const image = {
        capability: 'text.generate',
        input: {
          messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }] }],
        },
      };
      const document = {
        capability: 'text.generate',
        input: {
          messages: [{ role: 'user', content: [{ type: 'document', mediaType: 'application/pdf', data: 'JVBERg==' }] }],
        },
      };
      const noImages = withModel('echo', ['chat']);
      expect(await failure(engine.invoke(context(), noImages, image))).toMatchObject({
        code: 'validation',
        message: expect.stringContaining('image'),
      });
      expect(
        await failure(engine.invoke(context(), withModel('echo', ['chat', 'image_input']), document)),
      ).toMatchObject({ code: 'validation', message: expect.stringContaining('document') });
      expect(gateway.calls).toHaveLength(0);
      await expect(engine.invoke(context(), withModel('echo', ['chat', 'image_input']), image)).resolves.toBeDefined();
      await expect(
        engine.invoke(context(), withModel('echo', ['chat', 'document_input']), document),
      ).resolves.toBeDefined();
    });

    it('refuses a reasoning effort the model does not offer (ADR 0028)', async () => {
      const reasoning = (effort: string) =>
        chat({ input: { messages: [{ role: 'user', content: 'hi' }], reasoning: { effort } } });
      const plain = scopeSnapshot();
      expect(await failure(engine.invoke(context(), plain, reasoning('low')))).toMatchObject({
        code: 'validation',
        message: expect.stringContaining('reasoning effort'),
      });
      const thinker = scopeSnapshot({
        catalog: [{ ...fakeModel('echo'), reasoningEfforts: ['low' as const, 'medium' as const] }],
      });
      expect(await failure(engine.invoke(context(), thinker, reasoning('high')))).toMatchObject({ code: 'validation' });
      expect(gateway.calls).toHaveLength(0);
      await expect(engine.invoke(context(), thinker, reasoning('low'))).resolves.toBeDefined();
    });

    it('accepts personal data only with product opt-in and an attested credential (ADR 0027)', async () => {
      const personal = chat({ dataClass: 'personal' });
      const attested = (over: Partial<ScopeSnapshot> = {}) => {
        const base = scopeSnapshot({ personalDataMode: true, ...over });
        return { ...base, credentials: { fake: { ...base.credentials.fake!, zeroRetentionAttested: true } } };
      };
      const notEnabled = { ...attested(), personalDataMode: false };
      const unattested = scopeSnapshot({ personalDataMode: true });
      const excluded = attested({
        catalog: [{ ...fakeModel('echo'), zeroRetentionExcluded: { source: 'test-source', verifiedOn: '2026-12-19' } }],
      });

      // Not enabled for the product, even with an attested credential.
      expect(await failure(engine.invoke(context(), notEnabled, personal))).toMatchObject({ code: 'policy_denied' });
      // Enabled, but nobody attested zero retention on the credential.
      expect(await failure(engine.invoke(context(), unattested, personal))).toMatchObject({
        code: 'policy_denied',
        message: expect.stringContaining('attestation'),
      });
      // Attested, but the provider documents this model as not coverable.
      expect(await failure(engine.invoke(context(), excluded, personal))).toMatchObject({ code: 'policy_denied' });
      expect(gateway.calls).toHaveLength(0);
      // All conditions hold: served, and the ledger row is flagged without any content.
      await expect(engine.invoke(context(), attested(), personal)).resolves.toBeDefined();
      expect(ledger.records.at(-1)).toMatchObject({ personalData: true, status: 'succeeded' });
      // Requests that are not marked stay unflagged and need no attestation.
      await engine.invoke(context(), unattested, chat());
      expect(ledger.records.at(-1)).toMatchObject({ personalData: false });
      expect(JSON.stringify(ledger.records)).not.toContain('private prompt');
    });

    it('rejects a model that lacks the capability or structured output', async () => {
      expect(await failure(engine.invoke(context(), withModel('echo', ['embeddings']), chat()))).toMatchObject({
        code: 'validation',
      });
      const structured = chat({ responseFormat: { type: 'json_schema', name: 'x', schema: {} } });
      expect(await failure(engine.invoke(context(), withModel('echo', ['chat']), structured))).toMatchObject({
        code: 'validation',
      });
      expect(gateway.calls).toHaveLength(0);
    });
  });

  describe('quotas and admission', () => {
    it('refuses a request over the customer request quota before calling the gateway', async () => {
      scope = scopeSnapshot({
        quotas: [{ level: 'customer', window: 'day', maxRequests: 1, maxTokens: null, maxConcurrent: null }],
      });
      await engine.invoke(context(), scope, chat());
      const error = await failure(engine.invoke(context(), scope, chat()));
      expect(error).toMatchObject({ code: 'quota_exceeded' });
      expect(gateway.calls).toHaveLength(1);
    });

    it('limits concurrency with a shared lease and releases it when the request ends', async () => {
      scope = scopeSnapshot({
        catalog: [fakeModel('hang')],
        quotas: [{ level: 'product', window: 'day', maxRequests: null, maxTokens: null, maxConcurrent: 1 }],
      });
      const controller = new AbortController();
      const first = failure(engine.invoke(context(), scope, chat(), controller.signal));
      await vi.waitFor(() => expect(gateway.calls).toHaveLength(1));
      expect(ledger.leases.size).toBe(1);
      // The limit is product-wide: another customer of the product is refused too.
      expect(
        await failure(
          engine.invoke(context({ customerTenantId: 'cust-b' }), { ...scope, customerTenantId: 'cust-b' }, chat()),
        ),
      ).toMatchObject({
        code: 'quota_exceeded',
        retryAfterMs: 1000,
      });
      expect(gateway.calls).toHaveLength(1);
      controller.abort();
      expect(await first).toMatchObject({ code: 'cancelled' });
      expect(ledger.leases.size).toBe(0);
    });

    it('applies the lowest customer concurrency limit to that customer only', async () => {
      scope = scopeSnapshot({
        catalog: [fakeModel('hang')],
        quotas: [
          { level: 'customer', window: 'day', maxRequests: null, maxTokens: null, maxConcurrent: 3 },
          { level: 'customer', window: 'month', maxRequests: null, maxTokens: null, maxConcurrent: 1 },
        ],
      });
      const controller = new AbortController();
      const first = failure(engine.invoke(context(), scope, chat(), controller.signal));
      await vi.waitFor(() => expect(ledger.leases.size).toBe(1));
      expect(await failure(engine.invoke(context(), scope, chat()))).toMatchObject({ code: 'quota_exceeded' });
      const other = new AbortController();
      const second = failure(
        engine.invoke(
          context({ customerTenantId: 'cust-b' }),
          { ...scope, customerTenantId: 'cust-b' },
          chat(),
          other.signal,
        ),
      );
      await vi.waitFor(() => expect(ledger.leases.size).toBe(2));
      controller.abort();
      other.abort();
      await Promise.all([first, second]);
      expect(ledger.leases.size).toBe(0);
    });

    it('takes no lease without a concurrency limit', async () => {
      await engine.invoke(context(), scope, chat());
      scope = scopeSnapshot({
        quotas: [{ level: 'product', window: 'day', maxRequests: 100, maxTokens: null, maxConcurrent: null }],
      });
      await engine.invoke(context(), scope, chat());
      expect(ledger.leases.size).toBe(0);
      expect(ledger.records).toHaveLength(2);
    });

    it('releases the lease after success, routing failure and a refused idempotency key', async () => {
      const limited = (over: Partial<ScopeSnapshot> = {}) =>
        scopeSnapshot({
          quotas: [{ level: 'product', window: 'day', maxRequests: null, maxTokens: null, maxConcurrent: 1 }],
          ...over,
        });
      await engine.invoke(context(), limited(), chat({ idempotencyKey: 'k-1' }));
      expect(ledger.leases.size).toBe(0);
      expect(await failure(engine.invoke(context(), limited(), chat({ idempotencyKey: 'k-1' })))).toMatchObject({
        code: 'duplicate_request',
      });
      expect(await failure(engine.invoke(context(), limited({ credentials: {} }), chat()))).toMatchObject({
        code: 'credential_unavailable',
      });
      expect(ledger.leases.size).toBe(0);
      // The slot is free again.
      await engine.invoke(context(), limited(), chat());
    });

    it('releases a streaming lease when the client stops reading', async () => {
      scope = scopeSnapshot({
        quotas: [{ level: 'customer', window: 'day', maxRequests: null, maxTokens: null, maxConcurrent: 1 }],
      });
      // Gone before reading anything.
      const unread = await engine.stream(context(), scope, chat());
      expect(ledger.leases.size).toBe(1);
      await unread.events.return(undefined);
      expect(ledger.leases.size).toBe(0);
      expect(ledger.records[0]).toMatchObject({ errorCode: 'cancelled' });
      // Gone after the first delta.
      const partial = await engine.stream(context(), scope, chat());
      await partial.events.next();
      await partial.events.return(undefined);
      expect(ledger.leases.size).toBe(0);
      expect(ledger.records[1]).toMatchObject({ errorCode: 'cancelled' });
    });

    it('bounds a lease by the deadline plus grace and renews it for long requests', async () => {
      engine = new InferenceEngine(new CapabilityRegistry(), new AdapterGatewayClient(gateway), ledger, {
        maxAttempts: 1,
        maxRetriesPerRoute: 0,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
        rotationGraceMs: 0,
        leaseTtlMs: 40,
        leaseGraceMs: 7,
      });
      const quotas = [
        { level: 'product' as const, window: 'day' as const, maxRequests: null, maxTokens: null, maxConcurrent: 5 },
      ];
      // A request shorter than the TTL: deadline + grace, no renewal.
      const longTtl = new InferenceEngine(new CapabilityRegistry(), new AdapterGatewayClient(gateway), ledger, {
        maxAttempts: 1,
        maxRetriesPerRoute: 0,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
        rotationGraceMs: 0,
        leaseTtlMs: 60_000,
        leaseGraceMs: 7,
      });
      const stop = new AbortController();
      const short = failure(
        longTtl.invoke(
          context(),
          scopeSnapshot({ catalog: [fakeModel('hang')], quotas }),
          chat({ timeoutMs: 1_000 }),
          stop.signal,
        ),
      );
      await vi.waitFor(() => expect(ledger.leases.size).toBe(1));
      const ttl = [...ledger.leases.values()][0]!.ttlMs;
      expect(ttl).toBeGreaterThan(900);
      expect(ttl).toBeLessThanOrEqual(1_007);
      stop.abort();
      expect(await short).toMatchObject({ code: 'cancelled' });
      expect(ledger.renewals).toHaveLength(0);

      // Long request: capped at the TTL + grace, renewed every half TTL until it ends.
      const controller = new AbortController();
      const long = failure(
        engine.invoke(
          context(),
          scopeSnapshot({ catalog: [fakeModel('hang')], quotas }),
          chat({ timeoutMs: 5_000 }),
          controller.signal,
        ),
      );
      await vi.waitFor(() => expect(ledger.leases.size).toBe(1));
      expect([...ledger.leases.values()][0]!.ttlMs).toBe(47);
      await vi.waitFor(() => expect(ledger.renewals.length).toBeGreaterThanOrEqual(2));
      expect(ledger.renewals.every((r) => r.ttlMs === 47)).toBe(true);
      controller.abort();
      await long;
      const renewed = ledger.renewals.length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(ledger.renewals).toHaveLength(renewed);
      expect(ledger.leases.size).toBe(0);
    });

    it('refuses new work while the usage queue is full', async () => {
      ledger.full = true;
      await expect(engine.invoke(context(), scope, chat())).rejects.toBeInstanceOf(UsageBackpressureError);
      expect(gateway.calls).toHaveLength(0);
    });
  });

  describe('idempotency', () => {
    it('executes an idempotency key once per scope', async () => {
      await engine.invoke(context(), scope, chat({ idempotencyKey: 'k-1' }));
      expect(await failure(engine.invoke(context(), scope, chat({ idempotencyKey: 'k-1' })))).toMatchObject({
        code: 'duplicate_request',
      });
      expect(gateway.calls).toHaveLength(1);
      // Another customer's identical key is a different scope.
      await engine.invoke(
        context({ customerTenantId: 'cust-b' }),
        { ...scope, customerTenantId: 'cust-b' },
        chat({ idempotencyKey: 'k-1' }),
      );
      expect(gateway.calls).toHaveLength(2);
    });
  });

  describe('failures', () => {
    it.each(['invalid_credential', 'rate_limited', 'provider_transient', 'provider_permanent'] as const)(
      'surfaces gateway %s as a typed AiError',
      async (code) => {
        expect(await failure(engine.invoke(context(), withModel(`error-${code}`), chat()))).toMatchObject({ code });
      },
    );

    it('times out at the requested deadline', async () => {
      const started = Date.now();
      expect(await failure(engine.invoke(context(), withModel('hang'), chat({ timeoutMs: 1000 })))).toMatchObject({
        code: 'timeout',
      });
      expect(Date.now() - started).toBeLessThan(3000);
    });

    it('reports caller cancellation as cancelled', async () => {
      const controller = new AbortController();
      const pending = engine.invoke(context(), withModel('hang'), chat(), controller.signal);
      setTimeout(() => controller.abort(), 20);
      expect(await failure(pending)).toMatchObject({ code: 'cancelled' });
    });

    it('wraps unexpected adapter errors without leaking their message', async () => {
      vi.spyOn(gateway, 'invoke').mockRejectedValueOnce(new TypeError('boom with sk-test-fake-0000'));
      const error = await failure(engine.invoke(context(), scope, chat()));
      expect(error).toMatchObject({ code: 'unknown', message: 'The request failed' });
    });
  });

  describe('streaming', () => {
    it('emits start, deltas and done, then records usage', async () => {
      const session = await engine.stream(context(), scope, chat());
      expect(session.start).toMatchObject({ type: 'start', v: 1, model: { id: 'fake/echo' } });
      const events = [];
      for await (const event of session.events) events.push(event);
      expect(events.at(-1)).toMatchObject({ type: 'done', usage: { source: 'provider_reported' } });
      const text = events.flatMap((e) => (e.type === 'delta' ? [e.text] : [])).join('');
      expect(text).toMatch(/^fake response to 1 message/);
      expect(ledger.records).toEqual([expect.objectContaining({ id: session.start.requestId, status: 'succeeded' })]);
    });

    it('ends with an error event when the provider breaks mid-stream', async () => {
      const session = await engine.stream(context(), withModel('stream-break'), chat());
      const events = [];
      for await (const event of session.events) events.push(event);
      expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: 'ai_provider_transient' } });
      expect(ledger.records[0]).toMatchObject({ status: 'failed', errorCode: 'provider_transient' });
    });

    it('records a client disconnect as cancelled', async () => {
      const session = await engine.stream(context(), scope, chat());
      await session.events.next();
      await session.events.return(undefined);
      expect(ledger.records[0]).toMatchObject({ status: 'failed', errorCode: 'cancelled' });
    });

    it('rejects structured output and non-chat capabilities', async () => {
      const structured = chat({ responseFormat: { type: 'json_schema', name: 'x', schema: {} } });
      expect(await failure(engine.stream(context(), scope, structured))).toMatchObject({ code: 'validation' });
      expect(
        await failure(engine.stream(context(), scope, { capability: 'text.embed', input: { texts: ['a'] } })),
      ).toMatchObject({ code: 'validation' });
      expect(gateway.calls).toHaveLength(0);
    });
  });
});
