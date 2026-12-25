import { HttpException, HttpStatus } from '@nestjs/common';
import { type ApiErrorPayload } from '../../common/http/api-error.js';
import { type AiError, type AiErrorCode, type AiErrorDetail } from '../../ai/contracts/index.js';

// Stable HTTP mapping for AI errors (docs/ai-contracts.md). The `error.code` sent to products is
// `ai_<code>`, so AI failures are distinguishable from platform errors like `unauthenticated`.
export const AI_ERROR_HTTP_STATUS: Readonly<Record<AiErrorCode, number>> = {
  validation: HttpStatus.BAD_REQUEST,
  policy_denied: HttpStatus.FORBIDDEN,
  // The request was fine; the customer's provider key is not. 422 tells the product to act.
  invalid_credential: HttpStatus.UNPROCESSABLE_ENTITY,
  // Nothing to call the provider with: the product must configure (or re-enable) a credential.
  credential_unavailable: HttpStatus.UNPROCESSABLE_ENTITY,
  rate_limited: HttpStatus.TOO_MANY_REQUESTS,
  timeout: HttpStatus.GATEWAY_TIMEOUT,
  provider_transient: HttpStatus.BAD_GATEWAY,
  provider_permanent: HttpStatus.BAD_GATEWAY,
  // The provider answered, but not with output that satisfies the schema (fail closed).
  output_invalid: HttpStatus.BAD_GATEWAY,
  // The output token cap was reached; the caller can fix it by raising maxOutputTokens.
  output_truncated: HttpStatus.BAD_GATEWAY,
  cancelled: HttpStatus.REQUEST_TIMEOUT,
  // Platform limit, not a provider one; retryAfterMs points at the window reset.
  quota_exceeded: HttpStatus.TOO_MANY_REQUESTS,
  duplicate_request: HttpStatus.CONFLICT,
  // Redaction (ADR 0029): content it cannot handle is the caller's to change; a detector failure
  // is ours and may pass. Nothing reached the model in either case.
  redaction_unsupported: HttpStatus.UNPROCESSABLE_ENTITY,
  redaction_failed: HttpStatus.SERVICE_UNAVAILABLE,
  unknown: HttpStatus.INTERNAL_SERVER_ERROR,
};

export interface AiErrorPayload extends ApiErrorPayload {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly detail?: AiErrorDetail;
}

export class AiHttpException extends HttpException {
  constructor(readonly aiError: AiError) {
    const payload: AiErrorPayload = {
      code: `ai_${aiError.code}`,
      message: aiError.message,
      retryable: aiError.retryable,
      ...(aiError.retryAfterMs !== undefined && { retryAfterMs: aiError.retryAfterMs }),
      ...(aiError.detail !== undefined && { detail: aiError.detail }),
    };
    super(payload, AI_ERROR_HTTP_STATUS[aiError.code], { cause: aiError });
  }
}
