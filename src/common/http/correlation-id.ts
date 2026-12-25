import { randomUUID } from 'node:crypto';
import { type IncomingMessage } from 'node:http';

export const CORRELATION_ID_HEADER = 'x-request-id';

// Inbound IDs are accepted only if they are short and free of characters that could
// break log lines or headers; anything else is replaced with a fresh UUID.
const SAFE_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function resolveCorrelationId(inbound: string | string[] | undefined): string {
  const candidate = Array.isArray(inbound) ? inbound[0] : inbound;
  return candidate !== undefined && SAFE_CORRELATION_ID.test(candidate) ? candidate : randomUUID();
}

// Fastify `genReqId`: the request ID is the correlation ID. It is also set on the raw request so
// the HTTP logger (pino-http) logs the same value. The response header is set in configureApp.
export function correlationRequestId(raw: IncomingMessage): string {
  const id = resolveCorrelationId(raw.headers[CORRELATION_ID_HEADER]);
  raw.id = id;
  return id;
}

export function getCorrelationId(req: { readonly id?: unknown }): string | undefined {
  return typeof req.id === 'string' ? req.id : undefined;
}
