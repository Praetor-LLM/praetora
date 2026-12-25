import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { serveConsole } from './common/http/console-assets.js';
import {
  AppModule,
  APP_OPTIONS,
  configureApp,
  createHttpAdapter,
  ConfigValidationError,
  loadConfig,
  startTelemetry,
} from './host-v1.js';

async function bootstrap(): Promise<void> {
  // Validate configuration before anything else starts (fail fast).
  const config = loadConfig(process.env);
  // Before Nest so spans from startup on are captured; flushed on shutdown.
  const telemetry = startTelemetry(config);
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(config, telemetry),
    createHttpAdapter(config),
    APP_OPTIONS,
  );
  configureApp(app);
  serveConsole(app);
  await app.listen(config.port, config.host);
}

bootstrap().catch((err: unknown) => {
  if (err instanceof ConfigValidationError) {
    process.stderr.write(`${err.message}\n`);
  } else {
    process.stderr.write(`Fatal startup error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  }
  process.exit(1);
});
