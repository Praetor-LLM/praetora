import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import { loadConfig } from '../../config/index.js';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { baseLoggerOptions, httpLoggerOptions } from './logger-options.js';

function captureLogger(kind: 'pino' | 'pino-http' = 'pino') {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'info' });
  // The application logs through pino-http, which wraps the serializers.
  const logger =
    kind === 'pino' ? pino(baseLoggerOptions(config), stream) : pinoHttp(httpLoggerOptions(config), stream).logger;
  return { logger, output: () => lines.join('') };
}

describe('logger options', () => {
  const fakeSecret = 'sk-test-fake-0000';

  it('redacts secret-bearing fields wherever they appear', () => {
    const { logger, output } = captureLogger();
    logger.info(
      {
        req: { headers: { authorization: `Bearer ${fakeSecret}`, 'x-portkey-api-key': fakeSecret } },
        credential: { apiKey: fakeSecret, key: fakeSecret, provider: 'openai' },
        token: fakeSecret,
      },
      'test',
    );
    expect(output()).not.toContain(fakeSecret);
    expect(output()).toContain('[REDACTED]');
    expect(output()).toContain('"provider":"openai"');
  });

  it('adds service and environment to every line', () => {
    const { logger, output } = captureLogger();
    logger.info('hello');
    expect(JSON.parse(output())).toMatchObject({ service: 'praetor-llm', env: 'local', msg: 'hello' });
  });

  it('serializes requests without headers, bodies or query strings', () => {
    const options = httpLoggerOptions(loadConfig({ NODE_ENV: 'test' }));
    const serializeReq = options.serializers?.req as (req: unknown) => Record<string, unknown>;
    const serialized = serializeReq({
      id: 'abc',
      method: 'POST',
      url: `/v1/things?token=${fakeSecret}`,
      headers: { authorization: fakeSecret },
      body: { prompt: 'private' },
    });
    expect(serialized).toEqual({ id: 'abc', method: 'POST', path: '/v1/things' });
  });

  // Fastify's middleware layer rewrites `url` relative to the mount point while middleware runs.
  it('logs and filters by the original URL', () => {
    const options = httpLoggerOptions(loadConfig({ NODE_ENV: 'test' }));
    const serializeReq = options.serializers?.req as (req: unknown) => Record<string, unknown>;
    expect(serializeReq({ id: 'a', method: 'GET', url: '/', originalUrl: '/v1/things?x=1' })).toEqual({
      id: 'a',
      method: 'GET',
      path: '/v1/things',
    });
    const ignore = (options.autoLogging as { ignore: (req: unknown) => boolean }).ignore;
    expect(ignore({ url: '/', originalUrl: '/health/ready' })).toBe(true);
    expect(ignore({ url: '/', originalUrl: '/v1/ai/invoke' })).toBe(false);
  });

  // Database errors embed the failed statement and its bound parameters, which hold customer content.
  describe.each(['pino', 'pino-http'] as const)('error serialization with %s', (kind) => {
    const content = 'CONFIDENTIAL-DOCUMENT-TEXT-MARKER';

    it('omits statement parameters from Drizzle query errors', () => {
      const { logger, output } = captureLogger(kind);
      const cause = Object.assign(new Error(`invalid input ${content}`), {
        code: '22P05',
        detail: `row ${content}`,
        severity: 'ERROR',
      });
      logger.error({ err: new DrizzleQueryError('insert into jobs (payload) values ($1)', [content], cause) }, 'x');
      const line = output();
      expect(line).not.toContain(content);
      expect(line).toContain('DrizzleQueryError');
      expect(line).toContain('22P05');
    });

    it('omits row values from plain database errors', () => {
      const { logger, output } = captureLogger(kind);
      logger.error(
        {
          err: Object.assign(new Error('duplicate key'), {
            code: '23505',
            detail: `Key (text)=(${content}) already exists.`,
            severity: 'ERROR',
            constraint: 'jobs_idempotency_uq',
          }),
        },
        'x',
      );
      const line = output();
      expect(line).not.toContain(content);
      expect(line).toContain('23505');
      expect(line).toContain('jobs_idempotency_uq');
    });

    it('keeps message and stack for ordinary errors', () => {
      const { logger, output } = captureLogger(kind);
      logger.error({ err: new TypeError('something broke') }, 'x');
      expect(output()).toContain('something broke');
      expect(output()).toContain('TypeError');
    });
  });
});
