import { type AdminExtensions } from './admin-auth/index.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { type AppConfig } from './config/index.js';
import { JobWorker, registerQueueGauges } from './jobs/index.js';
import { startTelemetry } from './observability/telemetry/otel-sdk.js';

// Worker process (docs/jobs.md): same modules and configuration as the API, no HTTP listener.
// SIGTERM stops claiming new jobs and waits for running ones (Nest shutdown hooks).
export async function startWorker(config: AppConfig, extensions: AdminExtensions = {}) {
  const telemetry = startTelemetry(config);
  const app = await NestFactory.createApplicationContext(AppModule.forRoot(config, telemetry, extensions), {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  const worker = app.get(JobWorker);
  registerQueueGauges(worker);
  worker.start();
  return app;
}
