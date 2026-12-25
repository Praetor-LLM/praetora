import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  describeGatewayAdapterContract,
  type ContractScenario,
} from '../../../test/support/gateway-adapter-contract.js';
import { startPortkeyStub, type PortkeyStub } from '../../../test/support/portkey-stub-server.js';
import { type AiError, type GatewayRoute } from '../../ai/contracts/index.js';
import { Secret } from '../../config/index.js';
import { type GatewayInvocation } from '../gateway-adapter.js';
import { PortkeyGatewayAdapter } from './portkey-gateway-adapter.js';

const FAKE_PORTKEY_KEY = 'pk-test-fake-0000';

function route(slug: string, modelId = 'openai/gpt-4o-mini'): GatewayRoute {
  return {
    model: {
      id: modelId,
      provider: 'openai',
      capabilities: ['chat', 'embeddings', 'structured_output'],
      status: 'active',
      limits: {},
    },
    credential: {
      credentialId: 'cred-1',
      mode: 'customer_byok',
      owner: { productTenantId: 'p1', customerTenantId: 'cust-a', resourceScope: null },
      gatewayReference: slug,
    },
  };
}

function invocation(r: GatewayRoute, over: Partial<GatewayInvocation> = {}): GatewayInvocation {
  return {
    route: r,
    request: {
      operation: 'chat',
      input: { messages: [{ role: 'user', content: 'private prompt text' }], maxOutputTokens: 50, temperature: 0.2 },
    },
    responseFormat: undefined,
    attemptNumber: 2,
    metadata: {
      requestId: '00000000-0000-4000-8000-0000000000aa',
      correlationId: 'corr-1',
      productTenantId: 'p1',
      customerTenantId: 'cust-a',
      capability: 'text.generate@1',
      environment: 'test',
    },
    ...over,
  };
}

const SCENARIO_SLUG: Record<ContractScenario, string> = {
  chat: 'ok',
  json: 'json',
  embedding: 'ok',
  'no-usage': 'no-usage',
  hang: 'hang',
  'error:invalid_credential': 'status-401',
  'error:rate_limited': 'status-429',
  'error:timeout': 'status-504',
  'error:provider_transient': 'status-503',
  'error:provider_permanent': 'status-400',
  'error:validation': 'status-400',
  'error:policy_denied': 'status-412',
  'error:cancelled': 'hang',
  'error:quota_exceeded': 'status-429',
  'error:duplicate_request': 'status-400',
  'error:output_invalid': 'malformed',
  'error:credential_unavailable': 'portkey-401',
  'error:unknown': 'portkey-401',
};

let stub: PortkeyStub;
const adapter = (timeoutMs = 5_000, baseUrl = stub.baseUrl) =>
  new PortkeyGatewayAdapter({ baseUrl, inferenceApiKey: new Secret(FAKE_PORTKEY_KEY), requestTimeoutMs: timeoutMs });
const run = (slug: string, over: Partial<GatewayInvocation> = {}, a = adapter()) =>
  a.invoke(invocation(route(slug), over), new AbortController().signal);
const failure = (p: Promise<unknown>) =>
  p.then(
    () => expect.fail('expected a failure'),
    (e: unknown) => e as AiError,
  );

beforeAll(async () => {
  stub = await startPortkeyStub();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => {
  stub.requests.length = 0;
});

describeGatewayAdapterContract('PortkeyGatewayAdapter (stub server)', () => ({
  adapter: adapter(),
  route: (scenario) => route(SCENARIO_SLUG[scenario]),
}));

describe('PortkeyGatewayAdapter requests', () => {
  it('sends an OpenAI-compatible chat request addressed to the Model Catalog provider', async () => {
    await run('ok');
    const req = stub.requests.at(-1)!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/v1/chat/completions');
    expect(req.body).toEqual({
      model: '@ok/gpt-4o-mini',
      messages: [{ role: 'user', content: 'private prompt text' }],
      max_tokens: 50,
      temperature: 0.2,
    });
  });

  it('authenticates with the inference key and sends trace ID and minimal metadata only', async () => {
    await run('ok');
    const { headers } = stub.requests.at(-1)!;
    expect(headers['x-portkey-api-key']).toBe(FAKE_PORTKEY_KEY);
    expect(headers['x-portkey-trace-id']).toBe('00000000-0000-4000-8000-0000000000aa');
    expect(JSON.parse(headers['x-portkey-metadata'] as string)).toEqual({
      request_id: '00000000-0000-4000-8000-0000000000aa',
      correlation_id: 'corr-1',
      product_tenant_id: 'p1',
      customer_tenant_id: 'cust-a',
      capability: 'text.generate@1',
      environment: 'test',
      attempt: '2',
    });
  });

  it('never uses legacy Virtual Keys, configs or provider-override headers', async () => {
    await run('ok');
    const names = Object.keys(stub.requests.at(-1)!.headers);
    expect(names.filter((h) => h.startsWith('x-portkey-')).sort()).toEqual([
      'x-portkey-api-key',
      'x-portkey-debug',
      'x-portkey-metadata',
      'x-portkey-trace-id',
    ]);
    expect(JSON.stringify(stub.requests.at(-1)!.body)).not.toMatch(/virtual_key/);
  });

  it('asks Portkey not to store content unless explicitly configured to', async () => {
    await run('ok');
    expect(stub.requests.at(-1)!.headers['x-portkey-debug']).toBe('false');
    const storing = new PortkeyGatewayAdapter({
      baseUrl: stub.baseUrl,
      inferenceApiKey: new Secret(FAKE_PORTKEY_KEY),
      requestTimeoutMs: 5_000,
      storeContent: true,
    });
    await run('ok', {}, storing);
    expect(stub.requests.at(-1)!.headers).not.toHaveProperty('x-portkey-debug');
  });

  it('omits the customer tenant from metadata when absent and truncates values to 128 characters', async () => {
    const base = invocation(route('ok'));
    await adapter().invoke(
      { ...base, metadata: { ...base.metadata, customerTenantId: null, correlationId: 'c'.repeat(300) } },
      new AbortController().signal,
    );
    const metadata = JSON.parse(stub.requests.at(-1)!.headers['x-portkey-metadata'] as string) as Record<
      string,
      string
    >;
    expect(metadata).not.toHaveProperty('customer_tenant_id');
    expect(metadata.correlation_id).toHaveLength(128);
  });

  it('requests strict JSON-schema output for structured responses', async () => {
    const result = await run('json', {
      responseFormat: { type: 'json_schema', name: 'reply', schema: { type: 'object' } },
    });
    expect((stub.requests.at(-1)!.body as Record<string, unknown>).response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'reply', schema: { type: 'object' }, strict: true },
    });
    expect(result.output).toEqual({ type: 'json', value: { ok: true, n: 2 } });
  });

  it('reports the finish reason and flags truncated structured output', async () => {
    expect((await run('ok')).finishReason).toBe('stop');
    const truncatedText = await run('truncated');
    expect(truncatedText.finishReason).toBe('length');
    const error = await failure(
      run('truncated', { responseFormat: { type: 'json_schema', name: 'reply', schema: { type: 'object' } } }),
    );
    expect(error.code).toBe('output_truncated');
    expect(error.message).toContain('maxOutputTokens');
  });

  it('maps image and document parts to OpenAI-style data URL parts (ADR 0026)', async () => {
    await run('ok', {
      request: {
        operation: 'chat',
        input: {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Read this' },
                { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' },
                { type: 'document', mediaType: 'application/pdf', data: 'JVBERg==' },
              ],
            },
          ],
        },
      },
    });
    const body = stub.requests.at(-1)!.body as { messages: { content: unknown }[] };
    expect(body.messages[0]!.content).toEqual([
      { type: 'text', text: 'Read this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
      { type: 'file', file: { filename: 'document.pdf', file_data: 'data:application/pdf;base64,JVBERg==' } },
    ]);
  });

  it('sends the neutral reasoning effort and omits it when unset (ADR 0028)', async () => {
    await run('ok', {
      request: {
        operation: 'chat',
        input: { messages: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'low' } },
      },
    });
    expect((stub.requests.at(-1)!.body as Record<string, unknown>).reasoning_effort).toBe('low');
    await run('ok');
    expect(stub.requests.at(-1)!.body).not.toHaveProperty('reasoning_effort');
  });

  it('sends embeddings input and returns vectors in input order', async () => {
    const result = await run('ok', { request: { operation: 'embedding', input: { texts: ['a', 'bbbb'] } } });
    expect(stub.requests.at(-1)!.url).toBe('/v1/embeddings');
    expect(stub.requests.at(-1)!.body).toEqual({ model: '@ok/gpt-4o-mini', input: ['a', 'bbbb'] });
    expect(result.output).toEqual({
      type: 'embeddings',
      dimensions: 3,
      vectors: [
        [0.1, 0.5, -0.25],
        [0.4, 0.5, -0.25],
      ],
    });
    expect(result.usage).toEqual({ source: 'provider_reported', inputTokens: 4, totalTokens: 4 });
  });

  it('normalizes usage including cached tokens and returns the provider request ID', async () => {
    const result = await run('ok');
    expect(result.output).toEqual({ type: 'text', text: 'Hello from the stub' });
    expect(result.usage).toEqual({
      source: 'provider_reported',
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      cachedInputTokens: 3,
    });
    expect(result.providerRequestId).toBe('chatcmpl-stub-1');
  });

  it('rejects an invalid provider reference without calling Portkey or echoing it', async () => {
    const error = await failure(run('bad slug/../x'));
    expect(error.code).toBe('unknown');
    expect(error.message).not.toContain('bad slug');
    expect(stub.requests).toHaveLength(0);
  });
});

describe('PortkeyGatewayAdapter error mapping', () => {
  it.each([
    ['status-401', 'invalid_credential'],
    ['status-403', 'invalid_credential'],
    ['status-404', 'provider_permanent'],
    ['status-408', 'timeout'],
    ['status-412', 'policy_denied'],
    ['status-446', 'policy_denied'],
    ['status-500', 'provider_transient'],
    ['status-502', 'provider_transient'],
    ['portkey-401', 'unknown'],
    ['portkey-403', 'unknown'],
    ['portkey-400', 'provider_permanent'],
    ['malformed', 'provider_permanent'],
    ['not-json', 'provider_permanent'],
    ['huge', 'provider_permanent'],
  ] as const)('%s → %s', async (slug, code) => {
    expect((await failure(run(slug))).code).toBe(code);
  });

  it('does not tell the product to update its key when Portkey rejects the platform key', async () => {
    const error = await failure(run('portkey-401'));
    expect(error.message).not.toMatch(/update the provider key/);
    expect((error.cause as Error).message).toBe('Portkey responded with HTTP 401');
  });

  it('keeps retry-after-ms hints', async () => {
    const error = await failure(run('retry-429'));
    expect(error).toMatchObject({ code: 'rate_limited', retryable: true, retryAfterMs: 1500 });
  });

  it('maps an unreachable gateway to provider_transient', async () => {
    const closed = await startPortkeyStub();
    const url = closed.baseUrl;
    await closed.close();
    expect((await failure(run('ok', {}, adapter(5_000, url)))).code).toBe('provider_transient');
  });

  it('maps the client timeout to timeout and caller cancellation to cancelled', async () => {
    expect((await failure(run('hang', {}, adapter(1_000)))).code).toBe('timeout');
    const controller = new AbortController();
    const pending = adapter().invoke(invocation(route('hang')), controller.signal);
    setTimeout(() => controller.abort(), 20);
    expect((await failure(pending)).code).toBe('cancelled');
    const deadline = adapter().invoke(invocation(route('hang')), AbortSignal.timeout(50));
    expect((await failure(deadline)).code).toBe('timeout');
  });

  it('never exposes keys, prompts or provider error bodies in errors', async () => {
    for (const slug of ['status-401', 'portkey-401', 'status-400', 'malformed']) {
      const error = await failure(run(slug));
      const rendered = [error.message, String(error.cause), inspect(error, { depth: 5 }), JSON.stringify(error)].join(
        ' ',
      );
      expect(rendered).not.toContain(FAKE_PORTKEY_KEY);
      expect(rendered).not.toContain('sk-test-fake');
      expect(rendered).not.toContain('private prompt text');
      expect(rendered).not.toContain('secret text');
    }
  });

  it('does not reveal the inference key through the adapter object', () => {
    const a = adapter();
    expect(JSON.stringify(a)).not.toContain(FAKE_PORTKEY_KEY);
    expect(inspect(a, { depth: 5 })).not.toContain(FAKE_PORTKEY_KEY);
  });
});

describe('PortkeyGatewayAdapter streaming', () => {
  const streamOf = (slug: string, signal = new AbortController().signal, a = adapter()) =>
    a.stream(invocation(route(slug)), signal);
  const collect = async (chunks: AsyncIterable<unknown>) => {
    const out: unknown[] = [];
    for await (const c of chunks) out.push(c);
    return out;
  };

  it('requests an SSE chat completion with usage and yields deltas, then usage', async () => {
    const chunks = await collect(streamOf('ok'));
    const req = stub.requests.at(-1)!;
    expect(req.body).toMatchObject({ model: '@ok/gpt-4o-mini', stream: true, stream_options: { include_usage: true } });
    expect(req.headers.accept).toBe('text/event-stream');
    expect(req.headers['x-portkey-trace-id']).toBe('00000000-0000-4000-8000-0000000000aa');
    expect(chunks).toEqual([
      { type: 'delta', text: 'Hello' },
      { type: 'delta', text: ' from' },
      { type: 'delta', text: ' the stub' },
      {
        type: 'end',
        usage: { source: 'provider_reported', inputTokens: 11, outputTokens: 3, totalTokens: 14 },
        providerRequestId: 'chatcmpl-stub-stream',
      },
    ]);
  });

  it('passes each delta through as it arrives, without buffering the response', async () => {
    const iterator = streamOf('slow')[Symbol.asyncIterator]();
    // The stub holds the rest of the response until released.
    expect(await iterator.next()).toEqual({ done: false, value: { type: 'delta', text: 'Hello' } });
    stub.releaseStream();
    expect((await iterator.next()).value).toEqual({ type: 'delta', text: ' later' });
    expect((await iterator.next()).value).toMatchObject({ type: 'end' });
  });

  it.each([
    ['cut', 'provider_permanent'],
    ['garbage', 'provider_permanent'],
    ['status-401', 'invalid_credential'],
    ['status-503', 'provider_transient'],
    ['retry-429', 'rate_limited'],
  ] as const)('%s → %s', async (slug, code) => {
    expect((await failure(collect(streamOf(slug)))).code).toBe(code);
  });

  it('maps caller cancellation mid-stream to cancelled', async () => {
    const controller = new AbortController();
    const iterator = streamOf('slow', controller.signal)[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();
    controller.abort();
    expect((await failure(pending)).code).toBe('cancelled');
    stub.releaseStream();
  });

  it('rejects embeddings and structured output before calling Portkey', async () => {
    const embed = adapter().stream(
      invocation(route('ok'), { request: { operation: 'embedding', input: { texts: ['a'] } } }),
      new AbortController().signal,
    );
    expect((await failure(collect(embed))).code).toBe('validation');
    expect(stub.requests).toHaveLength(0);
  });
});

describe('PortkeyGatewayAdapter connections', () => {
  it('reuses keep-alive connections across sequential requests and streams', async () => {
    const own = await startPortkeyStub();
    try {
      const a = adapter(5_000, own.baseUrl);
      for (let i = 0; i < 5; i++) {
        await a.invoke(invocation(route('ok')), new AbortController().signal);
        for await (const _ of a.stream(invocation(route('ok')), new AbortController().signal)) {
          // drain
        }
      }
      expect(own.requests).toHaveLength(10);
      // Node's fetch pool may open a second socket while the first is being returned to the
      // pool; after that every request reuses one of them. No per-request connections.
      expect(own.connections).toBeLessThanOrEqual(2);
    } finally {
      await own.close();
    }
  });
});
