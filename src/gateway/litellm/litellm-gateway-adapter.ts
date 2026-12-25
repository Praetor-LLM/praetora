import { platformMetrics } from '../../observability/telemetry/telemetry.js';
import { z } from 'zod';
import {
  AiError,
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
  type GatewayResult,
  type GatewayStreamChunk,
} from '../gateway-adapter.js';
import { chatMessagesBody } from '../chat-messages.js';
import { LITELLM_HEADERS, LiteLlmHttp, LiteLlmResponseError, MAX_RESPONSE_BYTES } from './litellm-http.js';

export interface LiteLlmAdapterOptions {
  readonly baseUrl: string;
  // Virtual key limited to the LLM API routes (ADR 0024 §7).
  readonly inferenceApiKey: Secret;
  readonly requestTimeoutMs: number;
}

// The model group prefix created by LiteLlmCredentialProvisioner ("cred-<credentialId>"). No "/"
// or wildcard characters, so "<reference>/<model>" matches exactly one wildcard deployment.
export const REFERENCE_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;

// `error.type` values the proxy itself sets when it rejects the platform's own key or its
// permissions (litellm/proxy/_types.py ProxyErrorTypes, v1.113.2). Provider errors passed
// through keep the provider's type.
const PROXY_KEY_ERROR_TYPES: ReadonlySet<string> = new Set([
  'auth_error',
  'expired_key',
  'token_not_found_in_db',
  'auth_provider_unavailable',
]);
const PROXY_BUDGET_ERROR_TYPE = 'budget_exceeded';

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

// OpenAI-shaped error body ({"error": {"type", "code", ...}}). Only type and code are read;
// the message can echo input and is never kept.
const errorBodySchema = z.object({
  error: z.object({ type: z.string().max(128).nullish(), code: z.union([z.string(), z.number()]).nullish() }),
});

// Optional proxy-reported durations (v1.113.2 common_request_processing.py).
// An absent value is unknown. Headers on streams describe opening the stream only.
function recordTimings(headers: Headers, route: 'invoke' | 'stream'): void {
  for (const [stage, key] of [
    ['overhead', 'x-litellm-overhead-duration-ms'],
    ['upstream', 'x-litellm-timing-llm-api-ms'],
  ] as const) {
    const value = headers.get(key);
    if (value === null || !/^\d+(?:\.\d+)?$/.test(value)) continue;
    const ms = Number(value);
    if (Number.isFinite(ms)) platformMetrics.gatewayTiming(route, stage, ms);
  }
}

// GatewayAdapter for a self-hosted LiteLLM proxy (ADR 0024). OpenAI-compatible inference
// addressed as "<reference>/<model>", where the reference is the wildcard model group that
// LiteLlmCredentialProvisioner created for the credential. No SDK and no proxy-side retries or
// fallbacks: those belong to the platform.
export class LiteLlmGatewayAdapter implements GatewayAdapter {
  readonly id = 'litellm';
  private readonly http: LiteLlmHttp;

  constructor(private readonly options: LiteLlmAdapterOptions) {
    this.http = new LiteLlmHttp(options.baseUrl, options.requestTimeoutMs);
  }

  async invoke(invocation: GatewayInvocation, signal: AbortSignal): Promise<GatewayResult> {
    signal.throwIfAborted();
    const model = liteLlmModel(invocation.route);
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
          headers: headers(invocation),
        },
        signal,
      );
    } catch (err: unknown) {
      throw transportError(err, signal);
    }

    if (response.status < 200 || response.status > 299) {
      throw statusError(response.status, response.headers, response.body);
    }
    recordTimings(response.headers, 'invoke');
    return request.operation === 'embedding'
      ? embeddingsResult(response.body, request.input.texts.length)
      : chatResult(response.body, invocation.responseFormat?.type === 'json_schema');
  }

  // Streams a chat completion (OpenAI-compatible server-sent events with
  // stream_options.include_usage, so the final chunk carries usage). Deltas are yielded as they
  // arrive. LiteLLM reports a failure after the stream has started as an `{"error": ...}` event
  // followed by [DONE]; that is raised as an error, never treated as the end of the answer.
  async *stream(invocation: GatewayInvocation, signal: AbortSignal): AsyncGenerator<GatewayStreamChunk> {
    signal.throwIfAborted();
    const { request } = invocation;
    if (request.operation !== 'chat' || invocation.responseFormat?.type === 'json_schema') {
      throw new AiError('validation', 'Streaming supports chat without structured output only');
    }
    const model = liteLlmModel(invocation.route);
    let opened;
    try {
      opened = await this.http.open(
        {
          method: 'POST',
          path: '/chat/completions',
          apiKey: this.options.inferenceApiKey,
          body: { ...chatBody(invocation, model), stream: true, stream_options: { include_usage: true } },
          headers: headers(invocation),
        },
        signal,
      );
    } catch (err: unknown) {
      throw transportError(err, signal);
    }
    if (!opened.ok) {
      throw statusError(opened.response.status, opened.response.headers, opened.response.body);
    }

    recordTimings(opened.response.headers, 'stream');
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
        const failure = errorBodySchema.safeParse(json);
        if (failure.success) throw streamError(failure.data.error.code, failure.data.error.type);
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
}

// Only the platform request ID is sent, as LiteLLM's trace ID (all attempts of one logical
// request share it). Tenant IDs and other metadata are not sent: nothing in the proxy needs them,
// and whether every LiteLLM provider integration drops a body `metadata` field is unverified.
function headers(invocation: GatewayInvocation): Record<string, string> {
  return { [LITELLM_HEADERS.traceId]: invocation.metadata.requestId };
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
    if (size > maxBytes) throw new LiteLlmResponseError('LiteLLM stream exceeds the size limit', response.status);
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

// "<reference>/<model>". The platform provider prefix is dropped: the wildcard deployment behind
// the reference fixes the upstream provider and the credential.
function liteLlmModel(route: GatewayRoute): string {
  const reference = route.credential.gatewayReference;
  const separator = route.model.id.indexOf('/');
  const modelName = route.model.id.slice(separator + 1);
  if (!REFERENCE_PATTERN.test(reference) || separator < 1 || modelName === '') {
    // Misconfiguration on our side; the reference itself is not echoed.
    throw new AiError('unknown', safeAiMessage('unknown'), {
      cause: new Error('Invalid LiteLLM model reference or model ID in route'),
    });
  }
  return `${reference}/${modelName}`;
}

function errorType(body: unknown): string | undefined {
  const parsed = errorBodySchema.safeParse(body);
  return parsed.success ? (parsed.data.error.type ?? undefined) : undefined;
}

// True when the proxy itself refused the platform's key or its permissions, as opposed to a
// provider rejecting the customer's key.
function isProxyKeyRejection(status: number, type: string | undefined): boolean {
  if (status !== 401 && status !== 403) return false;
  return type !== undefined && (PROXY_KEY_ERROR_TYPES.has(type) || type.endsWith('_access_denied'));
}

export function statusError(status: number, headers: Headers | undefined, body: unknown): AiError {
  // The response body is deliberately not kept: provider error bodies can echo input or keys.
  const type = errorType(body);
  const proxyRejection = isProxyKeyRejection(status, type);
  const cause = new Error(`${proxyRejection ? 'LiteLLM' : 'provider via LiteLLM'} responded with HTTP ${status}`);
  if (type === PROXY_BUDGET_ERROR_TYPE) {
    return new AiError('policy_denied', safeAiMessage('policy_denied'), { cause });
  }
  if (proxyRejection) {
    // LiteLLM rejected the platform's own inference key. That is a platform misconfiguration,
    // not the customer's provider key, so it must not ask them to update it.
    return new AiError('unknown', safeAiMessage('unknown'), { cause });
  }
  const mapped = aiErrorFromHttpStatus(status, null, cause);
  const retryAfter = headers === undefined ? undefined : retryAfterMs(headers);
  return retryAfter === undefined
    ? mapped
    : new AiError(mapped.code, mapped.message, { cause, retryAfterMs: retryAfter });
}

// An `{"error": ...}` event inside a started stream. `code` is the HTTP status as a string
// (litellm/proxy/common_request_processing.py, v1.113.2); anything else is a transient failure.
function streamError(code: string | number | null | undefined, type: string | null | undefined): AiError {
  const status = Number(code);
  const known = Number.isInteger(status) && status >= 400 && status <= 599;
  return statusError(known ? status : 500, undefined, { error: { type: type ?? null } });
}

// LiteLLM returns provider headers both as-is and prefixed with "llm_provider-"
// (litellm_core_utils/llm_response_utils/get_headers.py). Clamped to an hour like parseRetryAfter.
function retryAfterMs(headers: Headers): number | undefined {
  for (const prefix of ['', 'llm_provider-']) {
    for (const name of ['retry-after-ms', 'x-ms-retry-after-ms']) {
      const ms = Number(headers.get(`${prefix}${name}`) ?? Number.NaN);
      if (Number.isFinite(ms) && ms >= 0) return Math.min(Math.round(ms), 3_600_000);
    }
  }
  return parseRetryAfter(headers.get('retry-after') ?? headers.get('llm_provider-retry-after'));
}

export function transportError(err: unknown, signal: AbortSignal): AiError {
  if (signal.aborted) return toAiError(err, signal);
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return new AiError('timeout', safeAiMessage('timeout'), { cause: err, detail: { reason: 'provider_timeout' } });
  }
  if (err instanceof LiteLlmResponseError) {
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
    cause: new Error(`LiteLLM returned a malformed ${what} response`),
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
