import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AiError, type AiErrorCode, normalizeUsage, safeAiMessage } from '../../ai/contracts/index.js';
import {
  type GatewayAdapter,
  type GatewayInvocation,
  type GatewayResult,
  type GatewayStreamChunk,
} from '../gateway-adapter.js';

// Deterministic in-process gateway for tests and local development. Makes no network calls.
//
// Behaviour is selected by the model name (the part after "fake/" in the model ID):
//   fake/echo (or anything else)  success; text = deterministic summary of the input
//   fake/json                     success; JSON output (for structured-output requests)
//   fake/repeat                   success; repeats the last message's text verbatim (JSON: {"text": ...})
//   fake/no-usage                 success without usage (usage.source = 'unavailable')
//   fake/hang                     never resolves until the signal aborts (timeouts/cancellation)
//   fake/error-<code>             fails with AiError(<code>), e.g. fake/error-rate_limited
//   fake/stream-break             (stream only) fails with provider_transient after one delta
// Test instances record invocations in `calls` for assertions. `failNext(model, code)` scripts failures
// for a model ID (consumed in order, before the model-name behaviour) to exercise retries and
// fallbacks deterministically.
@Injectable()
export class FakeGatewayAdapter implements GatewayAdapter {
  readonly id = 'fake';
  readonly calls: GatewayInvocation[] = [];
  private readonly scripted = new Map<string, { code: AiErrorCode; retryAfterMs?: number; usage?: boolean }[]>();

  // A long-running development server must not retain prompts and document input.
  constructor(private readonly recordCalls = true) {}

  failNext(modelId: string, code: AiErrorCode, options: { times?: number; retryAfterMs?: number } = {}): void {
    const queue = this.scripted.get(modelId) ?? [];
    for (let i = 0; i < (options.times ?? 1); i++) {
      queue.push({ code, ...(options.retryAfterMs !== undefined && { retryAfterMs: options.retryAfterMs }) });
    }
    this.scripted.set(modelId, queue);
  }

  reset(): void {
    this.calls.length = 0;
    this.scripted.clear();
  }

  async invoke(invocation: GatewayInvocation, signal: AbortSignal): Promise<GatewayResult> {
    if (this.recordCalls) this.calls.push(invocation);
    signal.throwIfAborted();
    const scripted = this.scripted.get(invocation.route.model.id)?.shift();
    if (scripted !== undefined) {
      throw new AiError(scripted.code, safeAiMessage(scripted.code), {
        ...(scripted.retryAfterMs !== undefined && { retryAfterMs: scripted.retryAfterMs }),
      });
    }
    const behaviour = invocation.route.model.id.split('/')[1] ?? 'echo';

    if (behaviour === 'hang') {
      await new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
      });
    }
    if (behaviour.startsWith('error-')) {
      const code = behaviour.slice('error-'.length) as AiErrorCode;
      throw new AiError(code, safeAiMessage(code), code === 'rate_limited' ? { retryAfterMs: 1000 } : {});
    }

    const providerRequestId = `fake-${invocation.metadata.requestId}-${invocation.attemptNumber}`;
    const { request } = invocation;

    if (request.operation === 'embedding') {
      const dimensions = invocation.route.model.limits.embeddingDimensions ?? 8;
      return {
        output: { type: 'embeddings', dimensions, vectors: request.input.texts.map((t) => vector(t, dimensions)) },
        usage: normalizeUsage({ inputTokens: tokens(request.input.texts.join(' ')) }, 'provider_reported', 'embedding'),
        providerRequestId,
      };
    }

    const prompt = request.input.messages
      .map((m) =>
        typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join(' '),
      )
      .join('\n');
    const inputTokens = tokens(prompt);
    if (behaviour === 'repeat') {
      const last = request.input.messages.at(-1)!;
      const said =
        typeof last.content === 'string'
          ? last.content
          : last.content.map((p) => (p.type === 'text' ? p.text : '')).join(' ');
      const usage = normalizeUsage({ inputTokens, outputTokens: tokens(said) }, 'provider_reported');
      return invocation.responseFormat?.type === 'json_schema'
        ? { output: { type: 'json', value: { text: said } }, usage, providerRequestId }
        : { output: { type: 'text', text: said }, usage, providerRequestId };
    }
    if (behaviour === 'json' || invocation.responseFormat?.type === 'json_schema') {
      const value = { echo: true, messages: request.input.messages.length, inputTokens };
      return {
        output: { type: 'json', value },
        usage: normalizeUsage({ inputTokens, outputTokens: 8 }, 'provider_reported'),
        providerRequestId,
      };
    }
    const text = `fake response to ${request.input.messages.length} message(s), ${inputTokens} input token(s)`;
    return {
      output: { type: 'text', text },
      usage:
        behaviour === 'no-usage'
          ? normalizeUsage(undefined, 'provider_reported')
          : normalizeUsage({ inputTokens, outputTokens: tokens(text) }, 'provider_reported'),
      providerRequestId,
    };
  }

  // Streams the same text invoke() would return, a few words per delta. Failures selected by
  // failNext() or the model name happen before the first chunk, like a refused connection.
  async *stream(invocation: GatewayInvocation, signal: AbortSignal): AsyncGenerator<GatewayStreamChunk> {
    if (invocation.request.operation !== 'chat' || invocation.responseFormat?.type === 'json_schema') {
      throw new AiError('validation', 'Streaming supports chat without structured output only');
    }
    const breakAfterFirst = invocation.route.model.id.endsWith('/stream-break');
    const result = await this.invoke(invocation, signal);
    if (result.output.type !== 'text') throw new AiError('validation', 'Streaming supports text output only');
    const words = result.output.text.split(/(?<= )/);
    for (let i = 0; i < words.length; i += 3) {
      signal.throwIfAborted();
      yield { type: 'delta', text: words.slice(i, i + 3).join('') };
      if (breakAfterFirst) throw new AiError('provider_transient', safeAiMessage('provider_transient'));
      // Let other work (and client disconnects) run between chunks, like a real network stream.
      await new Promise((resolve) => setImmediate(resolve));
    }
    yield {
      type: 'end',
      usage: result.usage,
      ...(result.providerRequestId !== undefined && { providerRequestId: result.providerRequestId }),
    };
  }
}

// Rough, deterministic token count (~4 characters per token) for fake usage only.
function tokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

// Deterministic unit vector derived from the text hash.
function vector(text: string, dimensions: number): number[] {
  const digest = createHash('sha256').update(text).digest();
  const raw = Array.from({ length: dimensions }, (_, i) => (digest[i % digest.length]! / 255) * 2 - 1);
  const norm = Math.hypot(...raw) || 1;
  return raw.map((v) => Number((v / norm).toFixed(6)));
}
