import { z } from 'zod';
import {
  AiError,
  type AiErrorCode,
  type AIUsage,
  aiErrorFromHttpStatus,
  normalizeFinishReason,
  type GatewayRoute,
  normalizeUsage,
  parseRetryAfter,
  safeAiMessage,
  toAiError,
} from '../../ai/contracts/index.js';
import { type Secret } from '../../config/index.js';
import {
  type GatewayAdapter,
  type GatewayInvocation,
  type GatewayRequestMetadata,
  type GatewayResult,
  type GatewayStreamChunk,
} from '../gateway-adapter.js';
import { chatMessagesBody } from '../chat-messages.js';
import { MAX_RESPONSE_BYTES, PORTKEY_HEADERS, PortkeyHttp, PortkeyResponseError } from './portkey-http.js';

export interface PortkeyAdapterOptions {
  readonly baseUrl: string;
  readonly inferenceApiKey: Secret;
  readonly requestTimeoutMs: number;
  // false (default): ask Portkey not to store request/response content ("DO NOT TRACK").
  readonly storeContent?: boolean;
}

// Portkey provider slugs (CreateIntegrationRequest/provider `slug` pattern in Portkey's OpenAPI).
const PROVIDER_SLUG_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;
// Portkey metadata values are strings of at most 128 characters.
const METADATA_VALUE_MAX = 128;

// Portkey-specific statuses (docs-core api-reference/inference-api/error-codes.mdx):
// 412 budget exhausted and 446 guardrail denied are gateway policy decisions, not provider
// failures. 246 (guardrail failed, request succeeded) is a 2xx and handled as success.
const PORTKEY_STATUS_CODES: Readonly<Record<number, AiErrorCode>> = {
  412: 'policy_denied',
  446: 'policy_denied',
};

const usageSchema = z
  .object({
    prompt_tokens: z.unknown().optional(),
    completion_tokens: z.unknown().optional(),
    total_tokens: z.unknown().optional(),
    prompt_tokens_details: z.object({ cached_tokens: z.unknown().optional() }).nullish(),
    completion_tokens_details: z.object({ reasoning_tokens: z.unknown().optional() }).nullish(),
  })
  .nullish();

const chatCompletionSchema = z.object({
  id: z.string().max(256).optional(),
  choices: z
    .array(z.object({ message: z.object({ content: z.string().nullish() }), finish_reason: z.string().nullish() }))
    .min(1),
  usage: usageSchema,
});

const streamChunkSchema = z.object({
  id: z.string().max(256).optional(),
  choices: z
    .array(
      z.object({ delta: z.object({ content: z.string().nullish() }).nullish(), finish_reason: z.string().nullish() }),
    )
    .optional(),
  usage: usageSchema,
});

const embeddingsSchema = z.object({
  data: z.array(z.object({ index: z.number().int().min(0), embedding: z.array(z.number()) })).min(1),
  usage: usageSchema,
});

// GatewayAdapter for Portkey's OpenAI-compatible inference API, using Model Catalog providers
// addressed as "@{provider_slug}/{model}" (ADR 0005). No Virtual Keys, no SDK, no gateway-side
// retries or configs: retries and fallbacks belong to the platform.
//
// The route's credential.gatewayReference is the Portkey provider slug created during BYOK
// provisioning. The platform model ID "<provider>/<model>" supplies the model name.
export class PortkeyGatewayAdapter implements GatewayAdapter {
  readonly id = 'portkey';
  private readonly http: PortkeyHttp;

  constructor(private readonly options: PortkeyAdapterOptions) {
    this.http = new PortkeyHttp(options.baseUrl, options.requestTimeoutMs);
  }

  async invoke(invocation: GatewayInvocation, signal: AbortSignal): Promise<GatewayResult> {
    signal.throwIfAborted();
    const model = portkeyModel(invocation.route);
    const { request } = invocation;
    const body =
      request.operation === 'embedding' ? { model, input: request.input.texts } : chatBody(invocation, model);

    let response;
    try {
      response = await this.http.send(
        {
          method: 'POST',
          path: request.operation === 'embedding' ? '/embeddings' : '/chat/completions',
          apiKey: this.options.inferenceApiKey,
          body,
          headers: this.headers(invocation),
        },
        signal,
      );
    } catch (err: unknown) {
      throw transportError(err, signal);
    }

    if (response.status < 200 || response.status > 299) {
      throw statusError(response.status, response.headers, response.body);
    }
    return request.operation === 'embedding'
      ? embeddingsResult(response.body, request.input.texts.length)
      : chatResult(response.body, invocation.responseFormat?.type === 'json_schema');
  }

  // Streams a chat completion (OpenAI-compatible server-sent events with
  // stream_options.include_usage, so the final chunk carries usage). Deltas are yielded as they
  // arrive; nothing is buffered beyond one event.
  async *stream(invocation: GatewayInvocation, signal: AbortSignal): AsyncGenerator<GatewayStreamChunk> {
    signal.throwIfAborted();
    const { request } = invocation;
    if (request.operation !== 'chat' || invocation.responseFormat?.type === 'json_schema') {
      throw new AiError('validation', 'Streaming supports chat without structured output only');
    }
    const model = portkeyModel(invocation.route);
    let opened;
    try {
      opened = await this.http.open(
        {
          method: 'POST',
          path: '/chat/completions',
          apiKey: this.options.inferenceApiKey,
          body: { ...chatBody(invocation, model), stream: true, stream_options: { include_usage: true } },
          headers: this.headers(invocation),
        },
        signal,
      );
    } catch (err: unknown) {
      throw transportError(err, signal);
    }
    if (!opened.ok) {
      throw statusError(opened.response.status, opened.response.headers, opened.response.body);
    }

    let usage: AIUsage = normalizeUsage(undefined, 'provider_reported');
    let providerRequestId: string | undefined;
    let finished = false;
    try {
      for await (const data of serverSentData(opened.response, MAX_RESPONSE_BYTES)) {
        if (data === '[DONE]') {
          finished = true;
          break;
        }
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          throw malformed('stream chunk');
        }
        const chunk = streamChunkSchema.safeParse(json);
        if (!chunk.success) throw malformed('stream chunk');
        providerRequestId ??= chunk.data.id;
        if (chunk.data.usage != null) usage = usageFrom(chunk.data.usage);
        const text = chunk.data.choices?.[0]?.delta?.content;
        if (typeof text === 'string' && text.length > 0) yield { type: 'delta', text };
      }
    } catch (err: unknown) {
      if (err instanceof AiError) throw err;
      throw transportError(err, signal);
    } finally {
      if (!finished) await opened.response.body?.cancel().catch(() => undefined);
    }
    if (!finished) throw malformed('stream (ended without [DONE])');
    yield { type: 'end', usage, ...(providerRequestId !== undefined && { providerRequestId }) };
  }

  private headers(invocation: GatewayInvocation): Record<string, string> {
    return {
      [PORTKEY_HEADERS.traceId]: invocation.metadata.requestId,
      [PORTKEY_HEADERS.metadata]: JSON.stringify(portkeyMetadata(invocation.metadata, invocation.attemptNumber)),
      ...(this.options.storeContent !== true && { [PORTKEY_HEADERS.debug]: 'false' }),
    };
  }
}

function chatBody(invocation: GatewayInvocation, model: string): Record<string, unknown> {
  const { request } = invocation;
  if (request.operation !== 'chat') throw new Error('chatBody requires a chat request');
  return {
    model,
    messages: chatMessagesBody(request.input.messages),
    ...(request.input.maxOutputTokens !== undefined && { max_tokens: request.input.maxOutputTokens }),
    ...(request.input.temperature !== undefined && { temperature: request.input.temperature }),
    // Neutral effort in OpenAI-compatible form; both gateways translate it for the provider.
    ...(request.input.reasoning !== undefined && { reasoning_effort: request.input.reasoning.effort }),
    ...(invocation.responseFormat?.type === 'json_schema' && {
      response_format: {
        type: 'json_schema',
        json_schema: { name: invocation.responseFormat.name, schema: invocation.responseFormat.schema, strict: true },
      },
    }),
  };
}

// The `data:` payloads of a server-sent event stream, one per event. Bounded by `maxBytes`.
async function* serverSentData(response: Response, maxBytes: number): AsyncGenerator<string> {
  if (response.body === null) return;
  const decoder = new TextDecoder();
  let buffer = '';
  let size = 0;
  for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += bytes.byteLength;
    if (size > maxBytes) throw new PortkeyResponseError('Portkey stream exceeds the size limit', response.status);
    buffer += decoder.decode(bytes, { stream: true }).replace(/\r\n?/g, '\n');
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data.length > 0) yield data;
    }
  }
}

// "@{provider_slug}/{model}". The platform provider prefix is dropped: the Portkey provider
// (and so the upstream AI provider) is fixed by the slug.
function portkeyModel(route: GatewayRoute): string {
  const slug = route.credential.gatewayReference;
  const separator = route.model.id.indexOf('/');
  const modelName = route.model.id.slice(separator + 1);
  if (!PROVIDER_SLUG_PATTERN.test(slug) || separator < 1 || modelName === '') {
    // Misconfiguration on our side; the reference itself is not echoed.
    throw new AiError('unknown', safeAiMessage('unknown'), {
      cause: new Error('Invalid Portkey provider reference or model ID in route'),
    });
  }
  return `@${slug}/${modelName}`;
}

// Only the fields of GatewayRequestMetadata, as strings of at most 128 characters (ADR 0005 §7).
function portkeyMetadata(metadata: GatewayRequestMetadata, attemptNumber: number): Record<string, string> {
  const values: Record<string, string> = {
    request_id: metadata.requestId,
    correlation_id: metadata.correlationId,
    product_tenant_id: metadata.productTenantId,
    capability: metadata.capability,
    environment: metadata.environment,
    attempt: String(attemptNumber),
  };
  if (metadata.customerTenantId !== null) values.customer_tenant_id = metadata.customerTenantId;
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.slice(0, METADATA_VALUE_MAX)]));
}

// Errors raised by Portkey itself (not passed through from the provider) carry
// {"status":"failure","message":...} and/or `x-portkey-gateway-exception: true` (gateway source
// handlerUtils.ts, requestValidator). Provider errors are passed through unchanged.
function isPortkeyOriginated(headers: Headers, body: unknown): boolean {
  if (headers.get('x-portkey-gateway-exception') === 'true') return true;
  return typeof body === 'object' && body !== null && (body as { status?: unknown }).status === 'failure';
}

function statusError(status: number, headers: Headers, body: unknown): AiError {
  // The response body is deliberately not kept: provider error bodies can echo input.
  const origin = isPortkeyOriginated(headers, body) ? 'Portkey' : 'provider via Portkey';
  const cause = new Error(`${origin} responded with HTTP ${status}`);
  const retryAfter = retryAfterMs(headers);
  const portkeyCode = PORTKEY_STATUS_CODES[status];
  if (portkeyCode !== undefined) return new AiError(portkeyCode, safeAiMessage(portkeyCode), { cause });
  if ((status === 401 || status === 403) && origin === 'Portkey') {
    // Portkey rejected the platform's own inference key (or its scopes). That is a platform
    // misconfiguration, not the customer's provider key, so it must not ask them to update it.
    return new AiError('unknown', safeAiMessage('unknown'), { cause });
  }
  const mapped = aiErrorFromHttpStatus(status, null, cause);
  return retryAfter === undefined
    ? mapped
    : new AiError(mapped.code, mapped.message, { cause, retryAfterMs: retryAfter });
}

// Portkey and providers send retry-after-ms (OpenAI, Azure) or Retry-After (gateway globals.ts
// POSSIBLE_RETRY_STATUS_HEADERS). Clamped to an hour like parseRetryAfter.
function retryAfterMs(headers: Headers): number | undefined {
  for (const name of ['retry-after-ms', 'x-ms-retry-after-ms']) {
    const ms = Number(headers.get(name) ?? Number.NaN);
    if (Number.isFinite(ms) && ms >= 0) return Math.min(Math.round(ms), 3_600_000);
  }
  return parseRetryAfter(headers.get('retry-after'));
}

function transportError(err: unknown, signal: AbortSignal): AiError {
  if (signal.aborted) return toAiError(err, signal);
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return new AiError('timeout', safeAiMessage('timeout'), { cause: err, detail: { reason: 'provider_timeout' } });
  }
  if (err instanceof PortkeyResponseError) {
    return new AiError('provider_permanent', safeAiMessage('provider_permanent'), { cause: err });
  }
  if (err instanceof TypeError) {
    // fetch network failure (DNS, connection refused/reset, TLS).
    return new AiError('provider_transient', safeAiMessage('provider_transient'), { cause: err });
  }
  return toAiError(err);
}

function malformed(what: string): AiError {
  return new AiError('provider_permanent', safeAiMessage('provider_permanent'), {
    cause: new Error(`Portkey returned a malformed ${what} response`),
  });
}

function usageFrom(raw: z.infer<typeof usageSchema>, operation: 'chat' | 'embedding' = 'chat') {
  if (raw === undefined || raw === null) return normalizeUsage(undefined, 'provider_reported');
  return normalizeUsage(
    {
      inputTokens: raw.prompt_tokens,
      outputTokens: raw.completion_tokens,
      totalTokens: raw.total_tokens,
      cachedInputTokens: raw.prompt_tokens_details?.cached_tokens,
      reasoningTokens: raw.completion_tokens_details?.reasoning_tokens,
    },
    'provider_reported',
    operation,
  );
}

function chatResult(body: unknown, structured: boolean): GatewayResult {
  const parsed = chatCompletionSchema.safeParse(body);
  if (!parsed.success) throw malformed('chat completion');
  const content = parsed.data.choices[0]!.message.content;
  if (content === undefined || content === null) throw malformed('chat completion (no content)');
  const usage = usageFrom(parsed.data.usage);
  const providerRequestId = parsed.data.id;
  const finishReason = normalizeFinishReason(parsed.data.choices[0]!.finish_reason);
  if (!structured) {
    return {
      output: { type: 'text', text: content },
      usage,
      ...(finishReason !== undefined && { finishReason }),
      ...(providerRequestId !== undefined && { providerRequestId }),
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    // A reply cut off by the output cap is not valid JSON; say so instead of calling it malformed.
    if (finishReason === 'length') throw new AiError('output_truncated', safeAiMessage('output_truncated'));
    throw malformed('structured output (not JSON)');
  }
  return {
    output: { type: 'json', value },
    usage,
    ...(finishReason !== undefined && { finishReason }),
    ...(providerRequestId !== undefined && { providerRequestId }),
  };
}

function embeddingsResult(body: unknown, expected: number): GatewayResult {
  const parsed = embeddingsSchema.safeParse(body);
  if (!parsed.success || parsed.data.data.length !== expected) throw malformed('embeddings');
  const ordered = [...parsed.data.data].sort((a, b) => a.index - b.index);
  const dimensions = ordered[0]!.embedding.length;
  const valid = ordered.every(
    (d, i) => d.index === i && d.embedding.length === dimensions && d.embedding.every(Number.isFinite),
  );
  if (!valid || dimensions === 0) throw malformed('embeddings');
  return {
    output: { type: 'embeddings', dimensions, vectors: ordered.map((d) => d.embedding) },
    usage: usageFrom(parsed.data.usage, 'embedding'),
  };
}
