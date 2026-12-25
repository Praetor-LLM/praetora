import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { type ApiErrorBody, type ApiErrorDetail, ERROR_CODE_BY_STATUS } from './api-error.js';
import { getCorrelationId } from './correlation-id.js';

// Fastify's own request errors (body parsing and limits) that carry a client status. Their
// messages can quote the request body, so only the status is used, with a fixed message. Nest's
// Fastify adapter turns them into an HttpException with a plain string message; the platform's
// own exceptions always carry an object payload.
const CLIENT_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  [HttpStatus.BAD_REQUEST]: 'Malformed request body',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'Request body exceeds the allowed size',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'Unsupported content type',
};

function fastifyClientStatus(exception: unknown): number | undefined {
  if (exception instanceof HttpException) {
    return typeof exception.getResponse() === 'string' ? exception.getStatus() : undefined;
  }
  if (typeof exception !== 'object' || exception === null) return undefined;
  const { code, statusCode } = exception as { code?: unknown; statusCode?: unknown };
  return typeof code === 'string' && code.startsWith('FST_ERR_CTP_') && typeof statusCode === 'number'
    ? statusCode
    : undefined;
}

// Converts every error into the stable `{ error: { code, message, correlationId, details? } }`
// envelope. Unexpected errors never expose their message or stack to the caller. Intentional
// errors (an HttpException carrying an explicit `code`, e.g. AiHttpException) keep their code and
// safe message at any status, plus optional retry hints.
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<FastifyRequest>();
    const res = ctx.getResponse<FastifyReply>();
    const correlationId = getCorrelationId(req);

    const parserStatus = fastifyClientStatus(exception);
    if (parserStatus !== undefined && CLIENT_ERROR_MESSAGES[parserStatus] !== undefined) {
      const body: ApiErrorBody = {
        error: {
          code: ERROR_CODE_BY_STATUS[parserStatus] ?? 'bad_request',
          message: CLIENT_ERROR_MESSAGES[parserStatus],
          ...(correlationId !== undefined && { correlationId }),
        },
      };
      void res.status(parserStatus).send(body);
      return;
    }

    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const body = this.toBody(exception, status, correlationId);

    if (status >= 500) {
      this.logger.error({ err: exception, correlationId, status }, 'Request failed');
    }
    if (body.error.retryAfterMs !== undefined) {
      void res.header('Retry-After', String(Math.ceil(body.error.retryAfterMs / 1000)));
    }
    void res.status(status).send(body);
  }

  private toBody(exception: unknown, status: number, correlationId: string | undefined): ApiErrorBody {
    const response = exception instanceof HttpException ? exception.getResponse() : undefined;
    const payload = typeof response === 'object' && response !== null ? (response as Record<string, unknown>) : {};
    const intentional = exception instanceof HttpException && typeof payload.code === 'string';
    if (!(exception instanceof HttpException) || (status >= 500 && !intentional)) {
      return {
        error: {
          code: ERROR_CODE_BY_STATUS[status] ?? 'internal_error',
          message: status === 503 ? 'Service unavailable' : 'Internal server error',
          ...(correlationId !== undefined && { correlationId }),
        },
      };
    }

    const code = typeof payload.code === 'string' ? payload.code : (ERROR_CODE_BY_STATUS[status] ?? 'error');
    const message =
      typeof payload.message === 'string'
        ? payload.message
        : typeof response === 'string'
          ? response
          : exception.message;
    const details = Array.isArray(payload.details) ? (payload.details as ApiErrorDetail[]) : undefined;
    const retryable = typeof payload.retryable === 'boolean' ? payload.retryable : undefined;
    const retryAfterMs =
      typeof payload.retryAfterMs === 'number' && Number.isFinite(payload.retryAfterMs) && payload.retryAfterMs >= 0
        ? payload.retryAfterMs
        : undefined;

    return {
      error: {
        code,
        message,
        ...(correlationId !== undefined && { correlationId }),
        ...(details !== undefined && { details }),
        ...(retryable !== undefined && { retryable }),
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      },
    };
  }
}
