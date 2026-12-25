import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { HttpExceptionFilter } from './common/http/http-exception.filter.js';
import { type AppConfig, ConfigModule } from './config/index.js';
import { DataPlaneModule } from './data-plane/index.js';
import { DatabaseModule } from './database/index.js';
import { HealthModule } from './health/index.js';
import { LoggingModule } from './observability/logging/logging.module.js';
import { type TelemetryHandle } from './observability/telemetry/otel-sdk.js';
import { TelemetryModule } from './observability/telemetry/telemetry.module.js';

// The live path as its own process (ADR 0023): /v1/ai/* and health checks, nothing else. No
// management module is loaded; the process reads policy snapshots, calls the gateway and appends
// usage. Run it behind path routing that sends /v1/ai/* here and everything else to the API
// (docs/operations/deployment.md). test/data-plane-boundary.e2e-spec.ts pins its module graph.
@Module({})
export class DataPlaneAppModule {
  static forRoot(config: AppConfig, telemetry?: TelemetryHandle): DynamicModule {
    return {
      module: DataPlaneAppModule,
      imports: [
        ConfigModule.forRoot(config),
        LoggingModule,
        ...(telemetry === undefined ? [] : [TelemetryModule.forRoot(telemetry)]),
        HealthModule,
        DatabaseModule,
        DataPlaneModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    };
  }
}
