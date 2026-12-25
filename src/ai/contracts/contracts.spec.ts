import { describe, expect, it } from 'vitest';
import { AiError, aiErrorFromHttpStatus, parseRetryAfter, safeAiMessage, toAiError } from './errors.js';
import { aiRequestSchema, inputModalities, textChars, textGenerateInputSchema } from './request.js';
import { normalizeUsage } from './usage.js';

describe('error mapping from gateway HTTP status', () => {
  it.each([
    [401, 'invalid_credential', false],
    [403, 'invalid_credential', false],
    [429, 'rate_limited', true],
    [408, 'timeout', true],
    [504, 'timeout', true],
    [500, 'provider_transient', true],
    [502, 'provider_transient', true],
    [503, 'provider_transient', true],
    [400, 'provider_permanent', false],
    [404, 'provider_permanent', false],
    [422, 'provider_permanent', false],
    [302, 'unknown', false],
  ] as const)('%i → %s (retryable=%s)', (status, code, retryable) => {
    const error = aiErrorFromHttpStatus(status);
    expect(error.code).toBe(code);
    expect(error.retryable).toBe(retryable);
    expect(error.message).toBe(safeAiMessage(code));
  });

  it('keeps Retry-After hints and the cause without exposing it in the message', () => {
    const cause = new Error('upstream body with sk-test-fake-0000');
    const error = aiErrorFromHttpStatus(429, '7', cause);
    expect(error.retryAfterMs).toBe(7000);
    expect(error.cause).toBe(cause);
    expect(error.message).not.toContain('sk-test-fake');
  });

  it('parses Retry-After seconds and dates, clamped to an hour', () => {
    const now = Date.parse('2026-10-25T12:00:00Z');
    expect(parseRetryAfter('2', now)).toBe(2000);
    expect(parseRetryAfter('Sun, 25 Oct 2026 12:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('99999', now)).toBe(3_600_000);
    expect(parseRetryAfter('-5', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});

describe('text.generate content parts (ADR 0026)', () => {
  const user = (content: unknown) => ({ messages: [{ role: 'user', content }] });
  it('accepts text, image and PDF parts and plain strings', () => {
    expect(textGenerateInputSchema.safeParse(user('hi')).success).toBe(true);
    expect(
      textGenerateInputSchema.safeParse(
        user([
          { type: 'text', text: 'x' },
          { type: 'image', mediaType: 'image/jpeg', data: 'aGVsbG8=' },
          { type: 'document', mediaType: 'application/pdf', data: 'JVBERg==' },
        ]),
      ).success,
    ).toBe(true);
  });

  it('rejects URLs, data: prefixes, bad media types, unknown keys and too many binary parts', () => {
    const image = (over: object) => ({ type: 'image', mediaType: 'image/png', data: 'aGVsbG8=', ...over });
    for (const bad of [
      [{ type: 'image', url: 'https://example.com/a.png' }],
      [image({ data: 'data:image/png;base64,aGVsbG8=' })],
      [image({ mediaType: 'image/svg+xml' })],
      [{ type: 'document', mediaType: 'image/png', data: 'aGVsbG8=' }],
      [image({ extra: 1 })],
      Array.from({ length: 11 }, () => image({})),
    ]) {
      expect(textGenerateInputSchema.safeParse(user(bad)).success).toBe(false);
    }
  });

  it('reports modalities and counts only text characters', () => {
    const messages = [
      {
        role: 'user' as const,
        content: [
          { type: 'image' as const, mediaType: 'image/png' as const, data: 'aGVsbG8=' },
          { type: 'text' as const, text: 'abc' },
        ],
      },
      { role: 'user' as const, content: 'de' },
    ];
    expect(inputModalities(messages)).toEqual(['image_input']);
    expect(textChars(messages)).toBe(5);
  });
});

describe('usage reasoning tokens (ADR 0028)', () => {
  it('keeps valid reasoning token counts and drops invalid ones', () => {
    expect(normalizeUsage({ inputTokens: 5, outputTokens: 20, reasoningTokens: 12 }, 'provider_reported')).toEqual({
      source: 'provider_reported',
      inputTokens: 5,
      outputTokens: 20,
      totalTokens: 25,
      reasoningTokens: 12,
    });
    expect(normalizeUsage({ inputTokens: 5, reasoningTokens: -1 }, 'provider_reported')).not.toHaveProperty(
      'reasoningTokens',
    );
  });

  it('accepts a reasoning effort and rejects unknown levels', () => {
    const input = (reasoning: unknown) => ({ messages: [{ role: 'user', content: 'x' }], reasoning });
    expect(textGenerateInputSchema.safeParse(input({ effort: 'low' })).success).toBe(true);
    for (const bad of [{ effort: 'off' }, { effort: 'max' }, { effort: 'low', budget: 1 }, {}]) {
      expect(textGenerateInputSchema.safeParse(input(bad)).success).toBe(false);
    }
  });
});

describe('error detail', () => {
  it('tells a client deadline from a provider timeout and carries a safe provider status', () => {
    const client = toAiError(new Error('aborted'), AbortSignal.abort(new DOMException('t', 'TimeoutError')));
    expect(client.detail).toEqual({ reason: 'client_timeout' });
    expect(client.message).toContain('timeoutMs');
    expect(aiErrorFromHttpStatus(504).detail).toEqual({ reason: 'provider_timeout', providerStatus: 504 });
    expect(aiErrorFromHttpStatus(400).detail).toEqual({ providerStatus: 400 });
    expect(aiErrorFromHttpStatus(429).detail).toBeUndefined();
  });
});

describe('toAiError', () => {
  it('passes AiErrors through', () => {
    const error = new AiError('rate_limited', 'x');
    expect(toAiError(error)).toBe(error);
  });

  it('classifies aborts as timeout or cancelled', () => {
    expect(toAiError(new Error('aborted'), AbortSignal.abort(new DOMException('t', 'TimeoutError'))).code).toBe(
      'timeout',
    );
    expect(toAiError(new Error('aborted'), AbortSignal.abort()).code).toBe('cancelled');
  });

  it('wraps unknown errors with a generic message', () => {
    const error = toAiError(new TypeError('cannot read secret of undefined'));
    expect(error.code).toBe('unknown');
    expect(error.message).toBe('The request failed');
    expect(error.retryable).toBe(false);
  });
});

describe('normalizeUsage', () => {
  it('keeps valid counts and derives total from input + output', () => {
    expect(normalizeUsage({ inputTokens: 10, outputTokens: 5 }, 'provider_reported')).toEqual({
      source: 'provider_reported',
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });

  it('prefers a reported total and keeps cached tokens', () => {
    expect(
      normalizeUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 20, cachedInputTokens: 4 }, 'gateway_reported'),
    ).toEqual({
      source: 'gateway_reported',
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 20,
      cachedInputTokens: 4,
    });
  });

  it('drops invalid values instead of guessing', () => {
    expect(normalizeUsage({ inputTokens: -1, outputTokens: 2.5, totalTokens: '30' }, 'provider_reported')).toEqual({
      source: 'unavailable',
    });
    expect(normalizeUsage({ inputTokens: 12, outputTokens: Number.NaN }, 'provider_reported')).toEqual({
      source: 'provider_reported',
      inputTokens: 12,
    });
  });

  it('derives the embeddings total from input tokens when no output or total was reported', () => {
    expect(normalizeUsage({ inputTokens: 7 }, 'provider_reported', 'embedding')).toEqual({
      source: 'provider_reported',
      inputTokens: 7,
      totalTokens: 7,
    });
    // A reported total always wins; chat usage without output tokens gets no derived total.
    expect(normalizeUsage({ inputTokens: 7, totalTokens: 9 }, 'provider_reported', 'embedding')).toMatchObject({
      totalTokens: 9,
    });
    expect(normalizeUsage({ inputTokens: 7 }, 'provider_reported')).toEqual({
      source: 'provider_reported',
      inputTokens: 7,
    });
  });

  it('reports unavailable when nothing was reported', () => {
    expect(normalizeUsage(undefined, 'provider_reported')).toEqual({ source: 'unavailable' });
    expect(normalizeUsage({}, 'provider_reported')).toEqual({ source: 'unavailable' });
  });
});

describe('consumer-facing request contract', () => {
  const valid = { capability: 'text.generate', input: { messages: [{ role: 'user', content: 'hi' }] } };

  it('accepts a minimal request', () => {
    expect(aiRequestSchema.safeParse(valid).success).toBe(true);
  });

  it.each(['productTenantId', 'customerTenantId', 'tenantId', 'apiKeyId', 'scopes', 'credentialId', 'provider'])(
    'rejects an attempt to pass %s in the body',
    (field) => {
      expect(aiRequestSchema.safeParse({ ...valid, [field]: 'spoofed' }).success).toBe(false);
    },
  );

  it('requires only provider-neutral fields (no Portkey-specific inputs)', () => {
    const shape = aiRequestSchema.shape;
    const required = Object.entries(shape)
      .filter(([, schema]) => !schema.safeParse(undefined).success)
      .map(([key]) => key);
    expect(required).toEqual(['capability']);
    expect(Object.keys(shape).join(' ')).not.toMatch(/portkey|virtual|slug|workspace|integration/i);
  });

  it('rejects Portkey-style model identifiers', () => {
    expect(aiRequestSchema.safeParse({ ...valid, model: '@openai-prod/gpt-4o' }).success).toBe(false);
    expect(aiRequestSchema.safeParse({ ...valid, model: 'openai/gpt-4o-mini' }).success).toBe(true);
  });

  it('bounds timeouts, idempotency keys and metadata', () => {
    expect(aiRequestSchema.safeParse({ ...valid, timeoutMs: 10 }).success).toBe(false);
    expect(aiRequestSchema.safeParse({ ...valid, idempotencyKey: 'bad key' }).success).toBe(false);
    const tooMany = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']));
    expect(aiRequestSchema.safeParse({ ...valid, metadata: tooMany }).success).toBe(false);
  });
});
