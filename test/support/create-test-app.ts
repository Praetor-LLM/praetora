import { type ModuleMetadata } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { type AdminExtensions } from '../../src/admin-auth/index.js';
import { AppModule } from '../../src/host-v1.js';
import { APP_OPTIONS, configureApp } from '../../src/app.setup.js';
import { createHttpAdapter } from '../../src/common/http/http-server.js';
import { type AppConfig, loadConfig } from '../../src/config/index.js';
import { DATABASE_CONNECTION } from '../../src/database/index.js';
import { createTestDatabase, type TestDatabase } from './database.js';

export interface TestAppOptions {
  readonly extensions?: AdminExtensions;
  readonly env?: NodeJS.ProcessEnv;
  readonly extra?: Pick<ModuleMetadata, 'imports' | 'controllers' | 'providers'>;
  // Replaces providers by token, e.g. the PII detector with a fake.
  readonly overrides?: readonly { readonly token: unknown; readonly value: unknown }[];
}

// Boots the real AppModule and HTTP pipeline (configureApp) with silent logging and a fresh,
// fully migrated in-process database.
export async function createTestApp(options: TestAppOptions = {}): Promise<{
  app: NestFastifyApplication;
  config: AppConfig;
  database: TestDatabase;
}> {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', ...options.env });
  const database = await createTestDatabase();
  let builder = Test.createTestingModule({
    imports: [AppModule.forRoot(config, undefined, options.extensions), ...(options.extra?.imports ?? [])],
    controllers: options.extra?.controllers ?? [],
    providers: options.extra?.providers ?? [],
  })
    .overrideProvider(DATABASE_CONNECTION)
    .useValue(database);
  for (const { token, value } of options.overrides ?? []) {
    builder = builder.overrideProvider(token as string).useValue(value);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config), APP_OPTIONS);
  configureApp(app);
  await app.init();
  // Fastify registers routes on init; supertest needs the server ready.
  await app.getHttpAdapter().getInstance().ready();
  return { app, config, database };
}
