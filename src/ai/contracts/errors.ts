// Typed, provider-neutral error taxonomy (ADR 0004). Adapters translate gateway/provider
// failures into these codes; the API maps them to stable HTTP responses (ai-http.ts).
export const AI_ERROR_CODES = [
  'validation', // request invalid for the capability/model (caller can fix)
  'policy_denied', // platform policy forbids the request (scope, model allowlist, quota)
  'invalid_credential', // provider rejected the credential (customer must update their key)
  'credential_unavailable', // no active credential is configured for the selected provider
  'rate_limited', // provider/gateway throttled the request
  'timeout', // deadline exceeded before a response
  'provider_transient', // retryable upstream failure (5xx, network)
  'provider_permanent', // non-retryable upstream rejection (bad model, unsupported input)
  'output_invalid', // the model's structured output failed server-side schema validation
  'output_truncated', // structured output was cut off by the output token cap (raise maxOutputTokens)
  'cancelled', // caller cancelled the request
  'quota_exceeded', // a platform quota or concurrency limit would be exceeded
  'duplicate_request', // the idempotency key was already used in this scope
  'redaction_unsupported', // redaction was required but cannot be applied to this content (ADR 0029)
  'redaction_failed', // PII detection failed or timed out; nothing was sent (ADR 0029)
  'unknown', // anything unclassified; treated as non-retryable
] as const;

export type AiErrorCode = (typeof AI_ERROR_CODES)[number];

const RETRYABLE: ReadonlySet<AiErrorCode> = new Set([
  'rate_limited',
  'timeout',
  'provider_transient',
  'redaction_failed',
]);

// Safe, machine-readable specifics of a failure. Never carries provider bodies or messages.
export interface AiErrorDetail {
  // Who ran out of time: the caller's own timeoutMs deadline, or the gateway/provider side.
  readonly reason?: 'client_timeout' | 'provider_timeout';
  // HTTP status the provider/gateway answered with (a number only).
  readonly providerStatus?: number;
}

export interface AiErrorOptions {
  readonly detail?: AiErrorDetail;
  // Hint from the provider/gateway (e.g. Retry-After), milliseconds.
  readonly retryAfterMs?: number;
  // Underlying error, kept for server-side logs only; never serialized to callers.
  readonly cause?: unknown;
}

// Messages must be safe to return to consuming products: no secrets, prompts, provider
// response bodies or internal configuration.
export class AiError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly detail: AiErrorDetail | undefined;

  constructor(
    readonly code: AiErrorCode,
    message: string,
    options: AiErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AiError';
    this.retryable = RETRYABLE.has(code);
    this.retryAfterMs = options.retryAfterMs;
    this.detail = options.detail;
  }
}

const SAFE_MESSAGES: Readonly<Record<AiErrorCode, string>> = {
  validation: 'The request is not valid for this capability or model',
  policy_denied: 'The request is not allowed by platform policy',
  invalid_credential: 'The provider rejected the configured credential; update the provider key',
  credential_unavailable: 'No active provider credential is configured for the selected model',
  rate_limited: 'The provider is rate limiting requests; retry later',
  timeout: 'The request timed out',
  provider_transient: 'The provider is temporarily unavailable',
  provider_permanent: 'The provider rejected the request',
  output_invalid: 'The model output did not match the required schema',
  output_truncated:
    'The model output was cut off by the output token limit; raise maxOutputTokens (thinking tokens count toward it)',
  cancelled: 'The request was cancelled',
  quota_exceeded: 'A usage quota has been reached',
  duplicate_request: 'A request with this idempotency key was already received',
  redaction_unsupported: 'PII redaction cannot be applied to this request; nothing was sent to the model',
  redaction_failed: 'PII detection failed; nothing was sent to the model',
  unknown: 'The request failed',
};

export function safeAiMessage(code: AiErrorCode): string {
  return SAFE_MESSAGES[code];
}

// Shared mapping for adapters that receive an HTTP status from a gateway or provider.
// Provider-neutral: it knows HTTP semantics, not any vendor's error bodies.
export function aiErrorFromHttpStatus(status: number, retryAfterHeader?: string | null, cause?: unknown): AiError {
  const code: AiErrorCode =
    status === 401 || status === 403
      ? 'invalid_credential'
      : status === 429
        ? 'rate_limited'
        : status === 408 || status === 504
          ? 'timeout'
          : status >= 500
            ? 'provider_transient'
            : status >= 400
              ? 'provider_permanent'
              : 'unknown';
  const retryAfterMs = parseRetryAfter(retryAfterHeader);
  const detail: AiErrorDetail = {
    ...(code === 'timeout' && { reason: 'provider_timeout' as const }),
    ...(code !== 'rate_limited' && status >= 400 && status <= 599 && { providerStatus: status }),
  };
  return new AiError(code, safeAiMessage(code), {
    ...(Object.keys(detail).length > 0 && { detail }),
    ...(retryAfterMs !== undefined && { retryAfterMs }),
    ...(cause !== undefined && { cause }),
  });
}

// Retry-After: delta-seconds or an HTTP date. Clamped to [0, 1 hour].
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === undefined || value === null || value.trim() === '') return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(Math.round(ms), 0), 3_600_000);
}

// Normalizes anything thrown inside an adapter or the AI service into an AiError. Unknown
// errors keep their original only as `cause` (for logs) and get a generic message.
export function toAiError(error: unknown, signal?: AbortSignal): AiError {
  if (error instanceof AiError) return error;
  if (signal?.aborted === true) {
    const reason: unknown = signal.reason;
    const timedOut = reason instanceof DOMException && reason.name === 'TimeoutError';
    const code: AiErrorCode = timedOut ? 'timeout' : 'cancelled';
    return timedOut
      ? new AiError(code, 'The request exceeded its timeoutMs deadline before the model answered; raise timeoutMs', {
          cause: error,
          detail: { reason: 'client_timeout' },
        })
      : new AiError(code, safeAiMessage(code), { cause: error });
  }
  return new AiError('unknown', safeAiMessage('unknown'), { cause: error });
}
