import { describe, expect, it } from 'vitest';
import { AiError, type AiErrorCode } from '../../ai/contracts/index.js';
import { type AttemptState, backoffDelayMs, decide, DEFAULT_INFERENCE_OPTIONS } from './retry-policy.js';

const state = (over: Partial<AttemptState> = {}): AttemptState => ({
  attemptsMade: 1,
  retriesOnRoute: 0,
  hasFallback: false,
  remainingMs: 60_000,
  rotationRetryAvailable: false,
  ...over,
});
const err = (code: AiErrorCode, retryAfterMs?: number) =>
  new AiError(code, 'x', retryAfterMs === undefined ? {} : { retryAfterMs });
const half = () => 0.5;

describe('retry policy', () => {
  it.each(['rate_limited', 'timeout', 'provider_transient'] as const)('retries %s once on the same route', (code) => {
    expect(decide(err(code), state(), DEFAULT_INFERENCE_OPTIONS, half)).toEqual({ action: 'retry', delayMs: 125 });
    expect(decide(err(code), state({ retriesOnRoute: 1 }), DEFAULT_INFERENCE_OPTIONS, half)).toEqual({
      action: 'stop',
    });
    expect(decide(err(code), state({ retriesOnRoute: 1, hasFallback: true }), DEFAULT_INFERENCE_OPTIONS)).toEqual({
      action: 'fallback',
    });
  });

  it.each([
    'validation',
    'policy_denied',
    'provider_permanent',
    'output_invalid',
    'cancelled',
    'unknown',
    'credential_unavailable',
    'quota_exceeded',
  ] as const)('never retries or falls back on %s', (code) => {
    expect(decide(err(code), state({ hasFallback: true }), DEFAULT_INFERENCE_OPTIONS)).toEqual({ action: 'stop' });
  });

  it('honours Retry-After, and skips to a fallback when it is longer than the platform waits', () => {
    expect(decide(err('rate_limited', 1500), state(), DEFAULT_INFERENCE_OPTIONS)).toEqual({
      action: 'retry',
      delayMs: 1500,
    });
    expect(decide(err('rate_limited', 30_000), state({ hasFallback: true }), DEFAULT_INFERENCE_OPTIONS)).toEqual({
      action: 'fallback',
    });
    expect(decide(err('rate_limited', 30_000), state(), DEFAULT_INFERENCE_OPTIONS)).toEqual({ action: 'stop' });
  });

  it('does not wait past the request deadline', () => {
    expect(decide(err('provider_transient', 2000), state({ remainingMs: 1000 }), DEFAULT_INFERENCE_OPTIONS)).toEqual({
      action: 'stop',
    });
  });

  it('caps total attempts across retries and fallbacks', () => {
    expect(
      decide(err('provider_transient'), state({ attemptsMade: 3, hasFallback: true }), DEFAULT_INFERENCE_OPTIONS),
    ).toEqual({
      action: 'stop',
    });
  });

  it('retries an invalid credential once right after a rotation, otherwise falls back or stops', () => {
    expect(
      decide(err('invalid_credential'), state({ rotationRetryAvailable: true }), DEFAULT_INFERENCE_OPTIONS),
    ).toEqual({
      action: 'retry',
      delayMs: 0,
    });
    expect(decide(err('invalid_credential'), state({ hasFallback: true }), DEFAULT_INFERENCE_OPTIONS)).toEqual({
      action: 'fallback',
    });
    expect(decide(err('invalid_credential'), state(), DEFAULT_INFERENCE_OPTIONS)).toEqual({ action: 'stop' });
  });

  it('uses exponential backoff with full jitter bounded by the maximum', () => {
    const max = () => 1;
    expect(backoffDelayMs(1, DEFAULT_INFERENCE_OPTIONS, undefined, max)).toBe(250);
    expect(backoffDelayMs(3, DEFAULT_INFERENCE_OPTIONS, undefined, max)).toBe(1000);
    expect(backoffDelayMs(10, DEFAULT_INFERENCE_OPTIONS, undefined, max)).toBe(4000);
    expect(backoffDelayMs(2, DEFAULT_INFERENCE_OPTIONS, undefined, () => 0)).toBe(0);
  });
});
