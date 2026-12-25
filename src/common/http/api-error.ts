import { HttpStatus } from '@nestjs/common';

// Stable, documented error codes returned in the `error.code` field of every error response.
export const ERROR_CODE_BY_STATUS: Readonly<Record<number, string>> = {
  [HttpStatus.BAD_REQUEST]: 'bad_request',
  [HttpStatus.UNAUTHORIZED]: 'unauthenticated',
  [HttpStatus.FORBIDDEN]: 'forbidden',
  [HttpStatus.NOT_FOUND]: 'not_found',
  [HttpStatus.METHOD_NOT_ALLOWED]: 'method_not_allowed',
  [HttpStatus.CONFLICT]: 'conflict',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'payload_too_large',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'unsupported_media_type',
  [HttpStatus.UNPROCESSABLE_ENTITY]: 'unprocessable_entity',
  [HttpStatus.TOO_MANY_REQUESTS]: 'rate_limited',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'service_unavailable',
};

export interface ApiErrorDetail {
  readonly path: string;
  readonly message: string;
}

export interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly correlationId?: string;
    readonly details?: readonly ApiErrorDetail[];
    // Present on errors the caller may retry (e.g. AI provider throttling).
    readonly retryable?: boolean;
    readonly retryAfterMs?: number;
  };
}

// Shape that exceptions may carry as their response object to set a specific code/details.
export interface ApiErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly details?: readonly ApiErrorDetail[];
}
