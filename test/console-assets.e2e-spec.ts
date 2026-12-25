import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { serveConsole } from '../src/common/http/console-assets.js';
import { createHttpAdapter } from '../src/common/http/http-server.js';
import { loadConfig } from '../src/config/index.js';
import { DATABASE_CONNECTION } from '../src/database/index.js';
import { AppModule } from '../src/host-v1.js';
import { createTestDatabase, type TestDatabase } from './support/database.js';

describe('web console served by the API (ADR 0034)', () => {
  let root: string;
  let database: TestDatabase;
  let app: NestFastifyApplication;
  const get = (url: string) => app.inject({ method: 'GET', url });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'praetor-console-'));
    const dir = join(root, 'dist');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(root, 'secret.txt'), 'outside');
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Console</title>');
    writeFileSync(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(join(dir, 'THIRD_PARTY_NOTICES.md'), '# Notices');
    writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'export {};');

    const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    database = await createTestDatabase();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] })
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(database)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config), APP_OPTIONS);
    configureApp(app);
    expect(serveConsole(app, join(root, 'missing'))).toBe(false);
    expect(serveConsole(app, dir)).toBe(true);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('serves the page without caching it, with a strict content security policy', async () => {
    for (const url of ['/', '/index.html']) {
      const res = await get(url);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.headers['cache-control']).toBe('no-cache');
      const csp = String(res.headers['content-security-policy']);
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain('unsafe-');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
  });

  it('caches hashed files for good and serves the icon and licence notices', async () => {
    const script = await get('/assets/index-abc123.js?v=1');
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(script.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await get('/favicon.svg')).headers['content-type']).toBe('image/svg+xml');
    expect((await get('/THIRD_PARTY_NOTICES.md')).body).toBe('# Notices');
  });

  it('does not hide API routes', async () => {
    expect((await get('/health/live')).json()).toMatchObject({ status: 'ok' });
    const res = await get('/v1/context');
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-security-policy']).toBeUndefined();
  });

  it('answers unknown paths with the API error envelope, never a file outside the console', async () => {
    for (const url of [
      '/v1/nope',
      '/nope',
      '/assets/nope.js',
      '/assets/../../secret.txt',
      '/assets/%2e%2e/%2e%2e/secret.txt',
      '/assets/..%2f..%2fsecret.txt',
    ]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toMatchObject({ error: { code: 'not_found' } });
    }
  });
});
