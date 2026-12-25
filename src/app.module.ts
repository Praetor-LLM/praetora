import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AdminModule } from './admin/index.js';
import { AdminAuthModule, type AdminExtensions, AdminExtensionsModule } from './admin-auth/index.js';
import { AiModule } from './ai/index.js';
import { AuditModule } from './audit/index.js';
import { RetrievalModule } from './capabilities/retrieval/index.js';
import { WebModule } from './capabilities/web/index.js';
import { HttpExceptionFilter } from './common/http/http-exception.filter.js';
import { type AppConfig, ConfigModule } from './config/index.js';
import { CredentialsModule } from './credentials/index.js';
import { CustomersModule } from './customers/index.js';
import { DatabaseModule } from './database/index.js';
import { GatewayModule } from './gateway/index.js';
import { HealthModule } from './health/index.js';
import { JobsModule } from './jobs/index.js';
import { ModelPolicyModule } from './model-policy/index.js';
import { LoggingModule } from './observability/logging/logging.module.js';
import { type TelemetryHandle } from './observability/telemetry/otel-sdk.js';
import { TelemetryModule } from './observability/telemetry/telemetry.module.js';
import { PlatformAuthModule } from './platform-auth/index.js';
import { PolicySnapshotsModule } from './policy-snapshots/index.js';
import { PromptsModule } from './prompts/index.js';
import { UsageModule } from './usage/index.js';

// Root module. For the domain modules see docs/concepts/architecture.md.
@Module({})
export class AppModule {
  static forRoot(config: AppConfig, telemetry?: TelemetryHandle, extensions: AdminExtensions = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        AdminExtensionsModule.forRoot(extensions),
        LoggingModule,
        ...(telemetry === undefined ? [] : [TelemetryModule.forRoot(telemetry)]),
        HealthModule,
        DatabaseModule,
        PlatformAuthModule,
        AuditModule,
        GatewayModule,
        CredentialsModule,
        CustomersModule,
        UsageModule,
        ModelPolicyModule,
        PromptsModule,
        JobsModule,
        AiModule,
        PolicySnapshotsModule,
        RetrievalModule,
        WebModule,
        AdminAuthModule,
        AdminModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    };
  }
}
