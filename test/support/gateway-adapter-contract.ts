import { describe, expect, it } from 'vitest';
import { AiError, type AiErrorCode, type GatewayRoute } from '../../src/ai/contracts/index.js';
import { type GatewayAdapter, type GatewayInvocation } from '../../src/gateway/index.js';

// output_truncated needs a structured request: covered per adapter. Redaction codes are raised
// before any gateway call (ADR 0029), never by an adapter.
type GatewayErrorCode = Exclude<AiErrorCode, 'output_truncated' | 'redaction_unsupported' | 'redaction_failed'>;
export type ContractScenario = 'chat' | 'json' | 'embedding' | 'no-usage' | 'hang' | `error:${GatewayErrorCode}`;

export interface AdapterContractHarness {
  readonly adapter: GatewayAdapter;
  // A route that makes the adapter exhibit the scenario (fake: model names; real adapters:
  // recorded fixtures or a stub server). Its gatewayReference is used to check for leaks.
  route(scenario: ContractScenario): GatewayRoute;
}

const ERROR_CODES: GatewayErrorCode[] = [
  'invalid_credential',
  'rate_limited',
  'timeout',
  'provider_transient',
  'provider_permanent',
];

function invocation(route: GatewayRoute, over: Partial<GatewayInvocation> = {}): GatewayInvocation {
  return {
    route,
    request: { operation: 'chat', input: { messages: [{ role: 'user', content: 'Say hello' }] } },
    responseFormat: undefined,
    attemptNumber: 1,
    metadata: {
      requestId: '00000000-0000-4000-8000-000000000001',
      correlationId: 'corr-contract',
      productTenantId: 'p1',
      customerTenantId: null,
      capability: 'text.generate@1',
      environment: 'test',
    },
    ...over,
  };
}

function expectValidUsage(usage: {
  source: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}) {
  for (const value of [usage.inputTokens, usage.outputTokens, usage.totalTokens]) {
    if (value !== undefined) expect(Number.isInteger(value) && value >= 0).toBe(true);
  }
  if (usage.source === 'unavailable') {
    expect(usage.inputTokens ?? usage.outputTokens ?? usage.totalTokens).toBeUndefined();
  }
  if (usage.inputTokens !== undefined && usage.outputTokens !== undefined && usage.totalTokens !== undefined) {
    expect(usage.totalTokens).toBeGreaterThanOrEqual(usage.inputTokens + usage.outputTokens);
  }
}

// Behaviour every GatewayAdapter must satisfy (src/gateway/gateway-adapter.ts).
export function describeGatewayAdapterContract(name: string, makeHarness: () => AdapterContractHarness): void {
  describe(`GatewayAdapter contract: ${name}`, () => {
    it('returns normalized text output and valid usage for chat', async () => {
      const h = makeHarness();
      const result = await h.adapter.invoke(invocation(h.route('chat')), new AbortController().signal);
      expect(result.output.type).toBe('text');
      expectValidUsage(result.usage);
      if (result.providerRequestId !== undefined) expect(typeof result.providerRequestId).toBe('string');
    });

    it('returns JSON output for structured-output requests', async () => {
      const h = makeHarness();
      const result = await h.adapter.invoke(
        invocation(h.route('json'), {
          responseFormat: { type: 'json_schema', name: 'reply', schema: { type: 'object' } },
        }),
        new AbortController().signal,
      );
      expect(result.output.type).toBe('json');
    });

    it('returns one finite vector per input text for embeddings', async () => {
      const h = makeHarness();
      const texts = ['alpha', 'beta', 'gamma'];
      const result = await h.adapter.invoke(
        invocation(h.route('embedding'), { request: { operation: 'embedding', input: { texts } } }),
        new AbortController().signal,
      );
      expect(result.output.type).toBe('embeddings');
      if (result.output.type !== 'embeddings') return;
      expect(result.output.vectors).toHaveLength(texts.length);
      for (const v of result.output.vectors) {
        expect(v).toHaveLength(result.output.dimensions);
        expect(v.every(Number.isFinite)).toBe(true);
      }
    });

    it('reports usage as unavailable instead of inventing counts', async () => {
      const h = makeHarness();
      const result = await h.adapter.invoke(invocation(h.route('no-usage')), new AbortController().signal);
      expect(result.usage).toEqual({ source: 'unavailable' });
    });

    it.each(ERROR_CODES)(
      'maps upstream failures to AiError(%s) without leaking the gateway reference',
      async (code) => {
        const h = makeHarness();
        const route = h.route(`error:${code}`);
        const error = await h.adapter.invoke(invocation(route), new AbortController().signal).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(AiError);
        expect((error as AiError).code).toBe(code);
        expect((error as AiError).retryable).toBe(['rate_limited', 'timeout', 'provider_transient'].includes(code));
        expect((error as AiError).message).not.toContain(route.credential.gatewayReference);
      },
    );

    it('rejects promptly when the signal aborts mid-request', async () => {
      const h = makeHarness();
      const controller = new AbortController();
      const pending = h.adapter.invoke(invocation(h.route('hang')), controller.signal);
      setTimeout(() => controller.abort(), 20);
      const started = Date.now();
      await expect(pending).rejects.toBeDefined();
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it('rejects immediately for an already-aborted signal', async () => {
      const h = makeHarness();
      const controller = new AbortController();
      controller.abort();
      await expect(h.adapter.invoke(invocation(h.route('chat')), controller.signal)).rejects.toBeDefined();
    });
  });
}
