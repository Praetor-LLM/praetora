import { FastifyAdapter } from '@nestjs/platform-fastify';
import { type AppConfig } from '../../config/index.js';
import { correlationRequestId } from './correlation-id.js';

const UNITS: Readonly<Record<string, number>> = { b: 1, kb: 1024, mb: 1024 * 1024 };

// "512kb", "1mb" (HTTP_BODY_LIMIT) in bytes, with 1024-based units as before.
export function parseByteSize(value: string): number {
  const match = /^(\d+)(b|kb|mb)$/.exec(value);
  if (!match) throw new Error(`Invalid byte size: ${value}`);
  return Number(match[1]) * UNITS[match[2]!]!;
}

// Fastify adapter for the API processes. Request logging is done by nestjs-pino, and the request
// ID is the validated correlation ID. Client IPs come from X-Forwarded-For only through
// TRUST_PROXY_HOPS trusted hops; 0 uses the socket address.
export function createHttpAdapter(config: AppConfig): FastifyAdapter {
  return new FastifyAdapter({
    logger: false,
    disableRequestLogging: true,
    bodyLimit: parseByteSize(config.httpBodyLimit),
    // Same rule as a hop count: the nearest TRUST_PROXY_HOPS addresses are trusted proxies.
    trustProxy: config.trustProxyHops === 0 ? false : (_address: string, hop: number) => hop < config.trustProxyHops,
    requestIdHeader: false,
    genReqId: correlationRequestId,
  });
}
