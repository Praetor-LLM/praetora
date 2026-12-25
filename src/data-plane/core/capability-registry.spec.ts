import { describe, expect, it } from 'vitest';
import { AI_ERROR_HTTP_STATUS, AiHttpException } from '../http/ai-http.js';
import { CapabilityRegistry } from './capability-registry.js';
import { AI_ERROR_CODES, AiError, textGenerateInputSchema } from '../../ai/contracts/index.js';

describe('CapabilityRegistry', () => {
  it('lists built-in capabilities without schemas or internal settings', () => {
    const list = new CapabilityRegistry().list();
    expect(list.map((c) => `${c.id}@${c.version}`)).toEqual(['text.embed@1', 'text.generate@1']);
    expect(Object.keys(list[0]!).sort()).toEqual(
      ['description', 'id', 'operation', 'status', 'supportsRedaction', 'supportsStructuredOutput', 'version'].sort(),
    );
  });

  it('resolves the newest non-deprecated version unless one is requested', () => {
    const registry = new CapabilityRegistry();
    const base = registry.resolve('text.generate');
    registry.register({ ...base, version: 2, status: 'beta' });
    registry.register({ ...base, version: 3, status: 'deprecated' });
    expect(registry.resolve('text.generate').version).toBe(2);
    expect(registry.resolve('text.generate', 3).version).toBe(3);
    expect(registry.resolve('text.generate', 1).version).toBe(1);
  });

  it('throws a validation AiError for unknown capabilities or versions', () => {
    const registry = new CapabilityRegistry();
    expect(() => registry.resolve('image.generate')).toThrow(AiError);
    expect(() => registry.resolve('text.generate', 9)).toThrow(/Unknown capability/);
  });

  it('rejects duplicate or malformed definitions', () => {
    const registry = new CapabilityRegistry();
    const base = registry.resolve('text.generate');
    expect(() => registry.register(base)).toThrow(/already registered/);
    expect(() => registry.register({ ...base, id: 'Bad', version: 5 })).toThrow(/Invalid capability/);
    expect(() =>
      registry.register({
        ...base,
        version: 7,
        inputSchema: textGenerateInputSchema,
        defaultTimeoutMs: 10,
        maxTimeoutMs: 1,
      }),
    ).toThrow(/default timeout/);
  });
});

describe('AI error → HTTP mapping', () => {
  it('maps every error code to a stable status', () => {
    expect(Object.keys(AI_ERROR_HTTP_STATUS).sort()).toEqual([...AI_ERROR_CODES].sort());
    expect(AI_ERROR_HTTP_STATUS).toEqual({
      validation: 400,
      policy_denied: 403,
      invalid_credential: 422,
      credential_unavailable: 422,
      rate_limited: 429,
      timeout: 504,
      provider_transient: 502,
      provider_permanent: 502,
      output_invalid: 502,
      output_truncated: 502,
      cancelled: 408,
      quota_exceeded: 429,
      duplicate_request: 409,
      redaction_unsupported: 422,
      redaction_failed: 503,
      unknown: 500,
    });
  });

  it('builds a safe payload with retry hints and no cause details', () => {
    const exception = new AiHttpException(
      new AiError('rate_limited', 'The provider is rate limiting requests; retry later', {
        retryAfterMs: 2000,
        cause: new Error('raw provider body'),
      }),
    );
    expect(exception.getStatus()).toBe(429);
    expect(exception.getResponse()).toEqual({
      code: 'ai_rate_limited',
      message: 'The provider is rate limiting requests; retry later',
      retryable: true,
      retryAfterMs: 2000,
    });
    expect(JSON.stringify(exception.getResponse())).not.toContain('raw provider body');
  });
});
