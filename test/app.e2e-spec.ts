import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Body, Controller, Get, HttpException, HttpStatus, Post } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { z } from 'zod';
import { ZodValidationPipe } from '../src/common/validation/zod-validation.pipe.js';
import { Public } from '../src/platform-auth/index.js';
import { createTestApp } from './support/create-test-app.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const echoSchema = z.strictObject({ name: z.string().min(1) });

// Test-only routes that exercise the global error filter and validation conventions.
// Public: these routes exercise error handling, not authentication.
@Public()
@Controller('test')
class ProbeController {
  @Post('echo')
  echo(@Body(new ZodValidationPipe(echoSchema)) body: z.infer<typeof echoSchema>): z.infer<typeof echoSchema> {
    return body;
  }

  @Get('boom')
  boom(): never {
    throw new Error('connection to db-internal-7:5432 failed with password=hunter2');
  }

  @Get('teapot')
  teapot(): never {
    throw new HttpException('No coffee here', HttpStatus.I_AM_A_TEAPOT);
  }
}

describe('Platform scaffold (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp({ env: { HTTP_BODY_LIMIT: '1kb' }, extra: { controllers: [ProbeController] } }));
  });

  afterAll(async () => {
    await app.close();
  });

  describe('health', () => {
    it('GET /health/live returns ok', async () => {
      const res = await request(app.getHttpServer()).get('/health/live').expect(200);
      expect(res.body).toEqual({ status: 'ok' });
    });

    it('GET /health/ready returns ok when all checks pass', async () => {
      const res = await request(app.getHttpServer()).get('/health/ready').expect(200);
      expect(res.body).toEqual({ status: 'ok', checks: { database: 'ok' } });
    });

    it('health probes are not under the API prefix', async () => {
      await request(app.getHttpServer()).get('/v1/health/live').expect(404);
    });
  });

  describe('correlation IDs', () => {
    it('generates an ID when none is sent', async () => {
      const res = await request(app.getHttpServer()).get('/health/live');
      expect(res.headers['x-request-id']).toMatch(UUID);
    });

    it('echoes a safe inbound ID', async () => {
      const res = await request(app.getHttpServer()).get('/health/live').set('x-request-id', 'client-abc-123');
      expect(res.headers['x-request-id']).toBe('client-abc-123');
    });

    it('replaces an unsafe inbound ID', async () => {
      const res = await request(app.getHttpServer()).get('/health/live').set('x-request-id', 'x'.repeat(200));
      expect(res.headers['x-request-id']).toMatch(UUID);
    });

    it('includes the ID in error responses', async () => {
      const res = await request(app.getHttpServer()).get('/v1/nope').set('x-request-id', 'trace-me').expect(404);
      expect(res.body).toEqual({
        error: { code: 'not_found', message: expect.any(String), correlationId: 'trace-me' },
      });
    });
  });

  describe('error handling', () => {
    it('hides internal error details behind a generic 500', async () => {
      const res = await request(app.getHttpServer()).get('/v1/test/boom').expect(500);
      expect(res.body.error).toMatchObject({ code: 'internal_error', message: 'Internal server error' });
      expect(JSON.stringify(res.body)).not.toMatch(/hunter2|db-internal-7/);
    });

    it('keeps the status and message of intentional HTTP errors', async () => {
      const res = await request(app.getHttpServer()).get('/v1/test/teapot').expect(418);
      expect(res.body.error).toMatchObject({ code: 'error', message: 'No coffee here' });
    });

    it('returns validation details without submitted values', async () => {
      const res = await request(app.getHttpServer())
        .post('/v1/test/echo')
        .send({ name: '', extra: 'sk-test-fake-0000' })
        .expect(400);
      expect(res.body.error.code).toBe('validation_failed');
      expect(res.body.error.details).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'name' })]));
      expect(JSON.stringify(res.body)).not.toContain('sk-test-fake-0000');
    });

    it('accepts valid input', async () => {
      await request(app.getHttpServer()).post('/v1/test/echo').send({ name: 'ok' }).expect(201, { name: 'ok' });
    });

    it('rejects bodies over the configured limit', async () => {
      const res = await request(app.getHttpServer())
        .post('/v1/test/echo')
        .send({ name: 'x'.repeat(2048) })
        .expect(413);
      expect(res.body.error).toMatchObject({ code: 'payload_too_large' });
    });

    it('rejects malformed JSON as a client error', async () => {
      const res = await request(app.getHttpServer())
        .post('/v1/test/echo')
        .set('content-type', 'application/json')
        .send('{"name": ')
        .expect(400);
      expect(res.body.error).toMatchObject({ code: 'bad_request', message: 'Malformed request body' });
    });

    it('never echoes request content from JSON parse errors', async () => {
      const res = await request(app.getHttpServer())
        .post('/v1/test/echo')
        .set('content-type', 'application/json')
        .set('x-request-id', 'parse-err')
        .send('{"apiKey": sk-test-fake-0000}')
        .expect(400);
      expect(res.body).toEqual({
        error: { code: 'bad_request', message: 'Malformed request body', correlationId: 'parse-err' },
      });
    });
  });

  describe('hardening', () => {
    it('does not advertise the framework', async () => {
      const res = await request(app.getHttpServer()).get('/health/live');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });
});

describe('Readiness failure (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const created = await createTestApp({ env: { READINESS_CHECK_TIMEOUT_MS: '500' } });
    app = created.app;
    // Simulate the database going away after startup.
    await created.database.close();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health/ready returns 503 when the database is unreachable', async () => {
    const res = await request(app.getHttpServer()).get('/health/ready').expect(503);
    expect(res.body).toEqual({ status: 'error', checks: { database: 'failed' } });
  });

  it('liveness stays up when a dependency is down', async () => {
    await request(app.getHttpServer()).get('/health/live').expect(200);
  });
});
