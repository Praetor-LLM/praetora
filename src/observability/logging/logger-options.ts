import { randomUUID } from 'node:crypto';
import { type IncomingMessage } from 'node:http';
import { type LoggerOptions, stdSerializers } from 'pino';
import { type Options as PinoHttpOptions } from 'pino-http';
import { type AppConfig } from '../../config/index.js';
import { activeTraceIds } from '../telemetry/telemetry.js';

// Defense in depth: request/response headers are not logged at all (see serializers), but any
// field with these names that reaches a log line through other objects is censored.
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-portkey-api-key"]',
  'res.headers["set-cookie"]',
  'authorization',
  'password',
  'secret',
  'token',
  'apiKey',
  'api_key',
  '*.authorization',
  '*.password',
  '*.secret',
  '*.token',
  '*.apiKey',
  '*.api_key',
  '*.key',
];

interface DbErrorShape {
  name?: unknown;
  code?: unknown;
  constraint?: unknown;
  query?: unknown;
  params?: unknown;
  detail?: unknown;
  severity?: unknown;
  cause?: unknown;
}

// Database errors carry the failed statement and its bound parameters (Drizzle puts both in the
// message, the stack and own properties; pg adds `detail` with row values). Parameters hold
// customer content, so such an error is reduced to its class and SQLSTATE code.
function dbErrorInChain(err: unknown): DbErrorShape | undefined {
  for (let e: unknown = err, depth = 0; typeof e === 'object' && e !== null && depth < 8; depth++) {
    const x = e as DbErrorShape;
    if (x.name === 'DrizzleQueryError' || 'params' in x || 'query' in x || 'detail' in x || x.severity !== undefined) {
      return x;
    }
    e = x.cause;
  }
  return undefined;
}

export function serializeError(input: unknown): unknown {
  // pino-http serializes an error before it calls this function, and keeps the original in `raw`.
  const raw = typeof input === 'object' && input !== null && 'raw' in input ? input.raw : undefined;
  const err = raw instanceof Error ? raw : input;
  if (!(err instanceof Error)) return err;
  if (dbErrorInChain(err) === undefined) return stdSerializers.err(err);
  let code: string | undefined;
  let constraint: string | undefined;
  for (let e: unknown = err, depth = 0; typeof e === 'object' && e !== null && depth < 8; depth++) {
    const x = e as DbErrorShape;
    if (code === undefined && typeof x.code === 'string' && /^[0-9A-Z]{5}$/.test(x.code)) code = x.code;
    if (constraint === undefined && typeof x.constraint === 'string') constraint = x.constraint;
    e = x.cause;
  }
  return {
    type: err.constructor.name,
    message: 'Database error (statement and parameters omitted)',
    ...(code !== undefined && { code }),
    ...(constraint !== undefined && { constraint }),
  };
}

export function baseLoggerOptions(config: AppConfig): LoggerOptions {
  return {
    level: config.logLevel,
    base: { service: 'praetor-llm', env: config.platformEnvironment },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    serializers: { err: serializeError },
    // Correlates log lines with traces: IDs only.
    mixin: () => activeTraceIds(),
  };
}

interface SerializedRequest {
  id?: unknown;
  method?: string | undefined;
  url?: string | undefined;
  originalUrl?: string | undefined;
}

// The request path without its query string (which may carry tokens). Fastify's middleware
// layer rewrites `url` relative to the mount point and keeps the full one in `originalUrl`.
function requestPath(req: SerializedRequest): string | undefined {
  return (req.originalUrl ?? req.url)?.split('?')[0];
}

// Only method, path and correlation ID are logged. Bodies, headers and remote addresses are
// never logged by default.
function serializeRequest(req: SerializedRequest): Record<string, unknown> {
  return { id: req.id, method: req.method, path: requestPath(req) };
}

function serializeResponse(res: { statusCode?: number }): Record<string, unknown> {
  return { statusCode: res.statusCode };
}

export function httpLoggerOptions(config: AppConfig): PinoHttpOptions {
  return {
    ...baseLoggerOptions(config),
    genReqId: (req: IncomingMessage) => (typeof req.id === 'string' ? req.id : randomUUID()),
    serializers: { req: serializeRequest, res: serializeResponse, err: serializeError },
    autoLogging: { ignore: (req: IncomingMessage) => requestPath(req)?.startsWith('/health/') ?? false },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
  };
}
