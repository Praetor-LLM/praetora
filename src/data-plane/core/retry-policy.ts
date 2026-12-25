import { type AiError, type AiErrorCode } from '../../ai/contracts/index.js';

// Bounded retry/fallback policy for one logical request. Configurable through
// AI_MAX_ATTEMPTS, AI_RETRY_BASE_DELAY_MS, AI_RETRY_MAX_DELAY_MS and AI_ROTATION_GRACE_MS.
export interface InferenceOptions {
  // Hard cap on gateway attempts per logical request, across retries and fallbacks.
  readonly maxAttempts: number;
  // Retries of the same route for a retryable failure before moving to a fallback.
  readonly maxRetriesPerRoute: number;
  readonly retryBaseDelayMs: number;
  // Longest backoff the platform will wait; a longer provider Retry-After skips to a fallback.
  readonly retryMaxDelayMs: number;
  // An invalid_credential this soon after a key rotation is retried once (rotation is not atomic).
  readonly rotationGraceMs: number;
  // Concurrency leases: lifetime cap (longer requests renew every half of it) and the grace past
  // the request's deadline before a lease left by a crashed process stops counting.
  readonly leaseTtlMs?: number;
  readonly leaseGraceMs?: number;
}

export const DEFAULT_LEASE_TTL_MS = 60_000;
export const DEFAULT_LEASE_GRACE_MS = 5_000;

export const DEFAULT_INFERENCE_OPTIONS: InferenceOptions = Object.freeze({
  maxAttempts: 3,
  maxRetriesPerRoute: 1,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 4_000,
  rotationGraceMs: 120_000,
});

const RETRY_SAME_ROUTE: ReadonlySet<AiErrorCode> = new Set(['rate_limited', 'timeout', 'provider_transient']);
// Failures a different model/credential may avoid: provider-side trouble or this credential.
const FALLBACK_ELIGIBLE: ReadonlySet<AiErrorCode> = new Set([
  'rate_limited',
  'timeout',
  'provider_transient',
  'invalid_credential',
]);

export type AttemptDecision =
  | { readonly action: 'retry'; readonly delayMs: number }
  | { readonly action: 'fallback' }
  | { readonly action: 'stop' };

export interface AttemptState {
  readonly attemptsMade: number;
  readonly retriesOnRoute: number;
  readonly hasFallback: boolean;
  readonly remainingMs: number;
  // invalid_credential within the rotation grace period, not yet retried on this route.
  readonly rotationRetryAvailable: boolean;
}

// What to do after a failed attempt. Never retries non-retryable failures (validation, policy,
// permanent provider errors, invalid output, cancellation, unknown).
export function decide(
  error: AiError,
  state: AttemptState,
  options: InferenceOptions,
  random: () => number = Math.random,
): AttemptDecision {
  if (state.attemptsMade >= options.maxAttempts) return { action: 'stop' };
  if (error.code === 'invalid_credential' && state.rotationRetryAvailable) return { action: 'retry', delayMs: 0 };
  if (RETRY_SAME_ROUTE.has(error.code) && state.retriesOnRoute < options.maxRetriesPerRoute) {
    const delayMs = backoffDelayMs(state.retriesOnRoute + 1, options, error.retryAfterMs, random);
    if (delayMs !== undefined && delayMs < state.remainingMs) return { action: 'retry', delayMs };
  }
  if (FALLBACK_ELIGIBLE.has(error.code) && state.hasFallback) return { action: 'fallback' };
  return { action: 'stop' };
}

// Exponential backoff with full jitter, honouring a provider/gateway Retry-After hint. Returns
// undefined when the hint is longer than the platform is willing to wait.
export function backoffDelayMs(
  retryNumber: number,
  options: InferenceOptions,
  retryAfterMs: number | undefined,
  random: () => number = Math.random,
): number | undefined {
  if (retryAfterMs !== undefined) return retryAfterMs > options.retryMaxDelayMs ? undefined : retryAfterMs;
  const ceiling = Math.min(options.retryMaxDelayMs, options.retryBaseDelayMs * 2 ** (retryNumber - 1));
  return Math.round(random() * ceiling);
}
