import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { APP_OPTIONS, configureApp } from './app.setup.js';
import { createHttpAdapter } from './common/http/http-server.js';
import { ConfigValidationError, loadConfig } from './config/index.js';
import { DataPlaneAppModule } from './data-plane-app.module.js';
import { startTelemetry } from './observability/telemetry/otel-sdk.js';

// Data-plane process (ADR 0023): serves only /v1/ai/* (plus /health/*). Same configuration and
// HTTP pipeline as the API; deploy it behind path routing for /v1/ai/*.
async function bootstrap(): Promise<void> {
  const config = loadConfig(process.env);
  const telemetry = startTelemetry(config);
  const app = await NestFactory.create<NestFastifyApplication>(
    DataPlaneAppModule.forRoot(config, telemetry),
    createHttpAdapter(config),
    APP_OPTIONS,
  );
  configureApp(app);
  await app.listen(config.port, config.host);
}

bootstrap().catch((err: unknown) => {
  if (err instanceof ConfigValidationError) {
    process.stderr.write(`${err.message}\n`);
  } else {
    process.stderr.write(
      `Fatal data-plane startup error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
  }
  process.exit(1);
});
