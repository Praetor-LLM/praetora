import { Global, Inject, Module, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { ReadinessRegistry } from '../health/index.js';
import { connectPostgres, DATABASE, DATABASE_CONNECTION, type DatabaseConnection } from './database.js';

// Global so domain modules can inject DATABASE for their repositories. Registers the
// "database" readiness check and closes the pool on shutdown.
@Global()
@Module({
  providers: [
    {
      provide: DATABASE_CONNECTION,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): DatabaseConnection => {
        if (config.databaseUrl === undefined) {
          throw new Error('DATABASE_URL is not configured; tests must override DATABASE_CONNECTION');
        }
        return connectPostgres({
          url: config.databaseUrl,
          telemetry: config.telemetry.endpoint !== undefined,
          poolMax: config.databasePoolMax,
          statementTimeoutMs: config.databaseStatementTimeoutMs,
          applicationName: `praetor-${config.platformEnvironment}`,
        });
      },
    },
    { provide: DATABASE, inject: [DATABASE_CONNECTION], useFactory: (c: DatabaseConnection) => c.db },
  ],
  exports: [DATABASE, DATABASE_CONNECTION],
})
export class DatabaseModule implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @Inject(DATABASE_CONNECTION) private readonly connection: DatabaseConnection,
    private readonly readiness: ReadinessRegistry,
  ) {}

  onModuleInit(): void {
    this.readiness.register({ name: 'database', check: (signal) => this.connection.ping(signal) });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.connection.close();
  }
}
