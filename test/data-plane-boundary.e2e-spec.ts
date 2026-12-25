import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ModulesContainer } from '@nestjs/core';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { createHttpAdapter } from '../src/common/http/http-server.js';
import { loadConfig } from '../src/config/index.js';
import { DataPlaneAppModule } from '../src/data-plane-app.module.js';
import { DATABASE_CONNECTION } from '../src/database/index.js';
import { createTestApp } from './support/create-test-app.js';
import { type TestDatabase } from './support/database.js';
import { seedTenancy, type SeededTenancy } from './support/tenancy-fixtures.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENTRY = 'src/data-plane-main.ts';

// What the data-plane process may load (ADR 0023): its own module, the shared primitives and
// infrastructure. No management module (tenancy services, auth, credentials, model policy,
// prompts, usage, billing, admin, audit, jobs, capabilities, snapshot compiler).
const ALLOWED = [
  'src/data-plane-main.ts',
  'src/data-plane-app.module.ts',
  'src/app.setup.ts',
  'src/data-plane/',
  'src/ai/contracts/',
  'src/common/',
  'src/config/',
  'src/database/',
  'src/gateway/',
  'src/health/',
  'src/observability/',
  'src/tenancy/tenancy.schema.ts', // foreign-key target only
];

// Every source file reachable from the entry point through runtime (non type-only) imports.
function runtimeImportClosure(entry: string): string[] {
  const seen = new Set<string>();
  const stack = [path.join(ROOT, entry)];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/^(?:import|export)\s(?!type\s)[^;]*?from\s+'(\.[^']+)'/gms)) {
      const target = path.resolve(path.dirname(file), match[1]!).replace(/\.js$/, '.ts');
      if (existsSync(target)) stack.push(target);
    }
  }
  return [...seen].map((f) => path.relative(ROOT, f).split(path.sep).join('/')).sort();
}

describe('Data-plane process boundary (ADR 0023)', () => {
  it('loads no management module from its entry point', () => {
    const files = runtimeImportClosure(ENTRY);
    expect(files).toContain('src/data-plane/http/data-plane.controller.ts');
    const outside = files.filter((f) => !ALLOWED.some((a) => (a.endsWith('/') ? f.startsWith(a) : f === a)));
    expect(outside).toEqual([]);
  });

  describe('running alone over a database the control plane compiled', () => {
    let control: NestFastifyApplication;
    let dataPlane: NestFastifyApplication;
    let database: TestDatabase;
    let seeded: SeededTenancy;
    const A = () => ({ authorization: `Bearer ${seeded.keys.full}`, 'x-customer-tenant-id': 'cust-a' });

    beforeAll(async () => {
      // The control plane (full API) seeds configuration and compiles snapshots.
      ({ app: control, database } = await createTestApp());
      seeded = await seedTenancy(control);
      await request(control.getHttpServer())
        .post('/v1/credentials')
        .set(A())
        .send({ provider: 'openai', apiKey: 'sk-test-fake-0000' })
        .expect(201);

      const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
      const moduleRef = await Test.createTestingModule({ imports: [DataPlaneAppModule.forRoot(config)] })
        .overrideProvider(DATABASE_CONNECTION)
        .useValue(database)
        .compile();
      dataPlane = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config), APP_OPTIONS);
      configureApp(dataPlane);
      await dataPlane.init();
      await dataPlane.getHttpAdapter().getInstance().ready();
    });

    afterAll(async () => {
      await dataPlane.close();
      await control.close();
    });

    it('contains only the data-plane, infrastructure and gateway modules', () => {
      const modules = [...dataPlane.get(ModulesContainer).values()].map((m) => m.metatype.name).sort();
      expect(modules).toEqual(
        [
          'ConfigModule',
          'DataPlaneAppModule',
          'DataPlaneModule',
          'DatabaseModule',
          'GatewayModule',
          'HealthModule',
          'InternalCoreModule',
          'LoggerModule',
          'LoggingModule',
          'RootTestModule', // @nestjs/testing's wrapper
        ].sort(),
      );
    });

    it('serves /v1/ai/invoke and nothing of the management API', async () => {
      const http = request(dataPlane.getHttpServer());
      const res = await http
        .post('/v1/ai/invoke')
        .set(A())
        .send({
          capability: 'text.generate',
          input: { messages: [{ role: 'user', content: 'hello' }] },
        });
      expect(res.status).toBe(200);
      expect(res.body.model.id).toBe('openai/gpt-4o-mini');
      for (const path of ['/v1/usage/summary', '/v1/credentials', '/v1/models', '/v1/admin/products']) {
        await request(dataPlane.getHttpServer()).get(path).set(A()).expect(404);
      }
      await request(dataPlane.getHttpServer()).get('/health/live').expect(200);
    });

    it('rejects unknown and revoked keys from snapshots alone', async () => {
      const body = { capability: 'text.generate', input: { messages: [{ role: 'user', content: 'hello' }] } };
      await request(dataPlane.getHttpServer()).post('/v1/ai/invoke').send(body).expect(401);
      await request(dataPlane.getHttpServer())
        .post('/v1/ai/invoke')
        .set({ authorization: `Bearer ${seeded.keys.revoked}`, 'x-customer-tenant-id': 'cust-a' })
        .send(body)
        .expect(401);
    });
  });
});
