import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { AiError } from '../../ai/contracts/index.js';
import { type ApiErrorPayload } from '../../common/http/api-error.js';
import { TenantClaimsFormatError } from '../../common/tenant-claims.js';
import { AccessDeniedError } from '../core/access.js';
import { SnapshotUnavailableError, UsageBackpressureError } from '../core/ports.js';
import { AiHttpException } from './ai-http.js';

// Error envelope of the data plane: the same `{ error: { code, message, correlationId, ... } }`
// and the same codes as the rest of the platform (docs/contracts/openapi.json lists them).
export const DATA_PLANE_ERRORS = {
  unauthenticated: { code: 'unauthenticated', message: 'Missing or invalid platform credential' },
  tenantContextDenied: { code: 'tenant_context_denied', message: 'Tenant context not permitted for this credential' },
  insufficientScope: { code: 'insufficient_scope', message: 'API key lacks a required scope' },
  snapshotUnavailable: { code: 'service_unavailable', message: 'Policy data is being updated; retry shortly' },
  backpressure: { code: 'service_unavailable', message: 'The platform is busy; retry shortly' },
} as const satisfies Record<string, ApiErrorPayload>;

const RETRY_SHORTLY_MS = 1000;

// Maps every data-plane failure to an HttpException the global filter renders. Unknown errors are
// rethrown unchanged (the filter reports them as 500 without details).
export function toHttpError(err: unknown): unknown {
  if (err instanceof AiError) return new AiHttpException(err);
  if (err instanceof AccessDeniedError) {
    if (err.kind === 'unauthenticated') return new UnauthorizedException(DATA_PLANE_ERRORS.unauthenticated);
    return new ForbiddenException(
      err.kind === 'insufficient_scope' ? DATA_PLANE_ERRORS.insufficientScope : DATA_PLANE_ERRORS.tenantContextDenied,
    );
  }
  if (err instanceof TenantClaimsFormatError) {
    const payload: ApiErrorPayload = { code: 'validation_failed', message: err.message, details: err.details };
    return new BadRequestException(payload);
  }
  if (err instanceof SnapshotUnavailableError || err instanceof UsageBackpressureError) {
    const base =
      err instanceof SnapshotUnavailableError ? DATA_PLANE_ERRORS.snapshotUnavailable : DATA_PLANE_ERRORS.backpressure;
    return new HttpException(
      { ...base, retryable: true, retryAfterMs: RETRY_SHORTLY_MS },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
  return err;
}
