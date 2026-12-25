import { type NestApplicationOptions, RequestMethod } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { platformMetrics } from './observability/telemetry/telemetry.js';
import { Logger } from 'nestjs-pino';
import { CORRELATION_ID_HEADER } from './common/http/correlation-id.js';
import { applySecurityHeaders } from './common/http/security-headers.js';

export const API_PREFIX = 'v1';

// Options for NestFactory.create / createNestApplication. Fastify parses JSON bodies itself
// (with the configured body limit); parser errors reach HttpExceptionFilter, which never echoes
// request content.
export const APP_OPTIONS: NestApplicationOptions = { bufferLogs: true, bodyParser: false };

// HTTP pipeline shared by the entry points and e2e tests so tests exercise the real
// configuration. Must run before `app.init()`/`app.listen()`.
export function configureApp(app: NestFastifyApplication): void {
  app.useLogger(app.get(Logger));
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onResponse', (req, reply, done) => {
      platformMetrics.http(req.routeOptions.url, reply.statusCode, reply.elapsedTime);
      done();
    })
    .addHook('onRequest', (req, reply, done) => {
      reply.header(CORRELATION_ID_HEADER, req.id);
      applySecurityHeaders(req.url, reply);
      done();
    });
  app.setGlobalPrefix(API_PREFIX, {
    exclude: [
      { path: 'health/live', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
    ],
  });
  app.enableShutdownHooks();
}
