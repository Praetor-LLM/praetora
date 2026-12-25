import { HttpException, HttpStatus } from '@nestjs/common';

// Admin authentication and authorization errors. Messages are deliberately generic: they never
// say whether a username exists, which factor failed, or why an account is unavailable.
export class AdminHttpError extends HttpException {
  constructor(
    status: number,
    code: string,
    message: string,
    extra: { retryAfterMs?: number; details?: { path: string; message: string }[] } = {},
  ) {
    super({ code, message, ...extra, ...(extra.retryAfterMs !== undefined && { retryable: true }) }, status);
  }
}

export const adminErrors = {
  unavailable: () =>
    new AdminHttpError(503, 'extension_unavailable', 'Authentication or policy service unavailable', {
      retryAfterMs: 1000,
    }),
  capacity: () => new AdminHttpError(429, 'product_limit', 'Organization product limit reached'),
  invalidCredentials: () =>
    new AdminHttpError(HttpStatus.UNAUTHORIZED, 'invalid_credentials', 'Invalid username or password'),
  invalidCode: () => new AdminHttpError(HttpStatus.UNAUTHORIZED, 'invalid_code', 'Invalid verification code'),
  tooManyAttempts: (retryAfterMs: number) =>
    new AdminHttpError(HttpStatus.TOO_MANY_REQUESTS, 'too_many_attempts', 'Too many attempts. Try again later.', {
      retryAfterMs: Math.max(1000, Math.ceil(retryAfterMs)),
    }),
  unauthenticated: () =>
    new AdminHttpError(HttpStatus.UNAUTHORIZED, 'admin_unauthenticated', 'Sign in as a platform administrator'),
  wrongStage: () =>
    new AdminHttpError(HttpStatus.FORBIDDEN, 'sign_in_incomplete', 'Finish signing in before using this action'),
  csrf: () => new AdminHttpError(HttpStatus.FORBIDDEN, 'csrf_failed', 'Missing or invalid request token'),
  forbidden: () =>
    new AdminHttpError(
      HttpStatus.FORBIDDEN,
      'admin_forbidden',
      'Your administrator account lacks a required permission',
    ),
  noProductAccess: () =>
    new AdminHttpError(HttpStatus.FORBIDDEN, 'product_access_denied', 'You do not have access to this product console'),
  stepUp: () =>
    new AdminHttpError(HttpStatus.FORBIDDEN, 'step_up_required', 'Confirm with your authenticator code to continue'),
  validation: (details: { path: string; message: string }[]) =>
    new AdminHttpError(HttpStatus.BAD_REQUEST, 'validation_failed', 'Validation failed', { details }),
  notFound: () => new AdminHttpError(HttpStatus.NOT_FOUND, 'not_found', 'Resource not found'),
  conflict: (code: string, message: string) => new AdminHttpError(HttpStatus.CONFLICT, code, message),
};
