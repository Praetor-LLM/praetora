import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { DATABASE_CONNECTION, type DatabaseConnection } from '../database/index.js';
import { GATEWAY_ADAPTER, type GatewayAdapter, GatewayModule } from '../gateway/index.js';
import { AdapterGatewayClient } from './adapters/gateway-client.js';
import { PostgresSnapshotReader } from './adapters/postgres-snapshot-reader.js';
import { PostgresUsageLedger } from './adapters/postgres-usage-ledger.js';
import { RedactorSidecarClient } from './adapters/redactor-sidecar-client.js';
import { CapabilityRegistry } from './core/capability-registry.js';
import { InferenceEngine } from './core/inference-engine.js';
import { type GatewayClient, type PiiDetector } from './core/ports.js';
import { Redactor } from './core/redaction/redactor.js';
import { type InferenceOptions } from './core/retry-policy.js';
import { GATEWAY_CLIENT, INFERENCE_OPTIONS, PII_DETECTOR, SNAPSHOT_READER, USAGE_LEDGER } from './data-plane.tokens.js';
import { DataPlaneAccess } from './http/data-plane-access.js';
import { DataPlaneController } from './http/data-plane.controller.js';

// Starts the snapshot listeners and flushes the usage queue before the database closes.
@Injectable()
class DataPlaneLifecycle implements OnModuleInit, BeforeApplicationShutdown, OnModuleDestroy {
  constructor(
    @Inject(SNAPSHOT_READER) private readonly snapshots: PostgresSnapshotReader,
    @Inject(USAGE_LEDGER) private readonly ledger: PostgresUsageLedger,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.snapshots.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.snapshots.stop();
    await this.ledger.stop();
  }

  // Test modules are closed without shutdown hooks; still stop timers and listeners.
  async onModuleDestroy(): Promise<void> {
    this.snapshots.stop();
    await this.ledger.stop();
  }
}

// The data plane (ADR 0023): the public live path /v1/ai/* and the inference engine behind it.
// Depends on four ports only (policy snapshots, gateway, usage ledger, PII detector) plus infrastructure
// (config, database connection, telemetry). Never imports management modules; an ESLint rule
// and a module-graph test enforce it. Runs inside the monolith or alone (src/data-plane/main.ts).
@Module({
  imports: [GatewayModule],
  controllers: [DataPlaneController],
  providers: [
    { provide: CapabilityRegistry, useFactory: () => new CapabilityRegistry() },
    {
      provide: INFERENCE_OPTIONS,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): InferenceOptions => ({
        ...config.inference,
        leaseTtlMs: config.dataPlane.leaseTtlMs,
        leaseGraceMs: config.dataPlane.leaseGraceMs,
      }),
    },
    {
      provide: SNAPSHOT_READER,
      inject: [DATABASE_CONNECTION, APP_CONFIG],
      useFactory: (connection: DatabaseConnection, config: AppConfig) =>
        new PostgresSnapshotReader(connection, {
          ttlMs: config.dataPlane.snapshotTtlMs,
          waitMs: config.dataPlane.snapshotWaitMs,
        }),
    },
    {
      provide: USAGE_LEDGER,
      inject: [DATABASE_CONNECTION, APP_CONFIG],
      useFactory: (connection: DatabaseConnection, config: AppConfig) =>
        new PostgresUsageLedger(
          connection,
          {
            flushMs: config.dataPlane.usageFlushMs,
            batchSize: config.dataPlane.usageBatch,
            queueLimit: config.dataPlane.usageQueueLimit,
            counterCacheMs: config.dataPlane.counterCacheMs,
          },
          new Logger('UsageWriter'),
        ),
    },
    {
      provide: GATEWAY_CLIENT,
      inject: [GATEWAY_ADAPTER],
      useFactory: (adapter: GatewayAdapter) => new AdapterGatewayClient(adapter),
    },
    {
      provide: PII_DETECTOR,
      inject: [APP_CONFIG],
      // null, not undefined: Nest treats an undefined factory result as missing.
      useFactory: (config: AppConfig): PiiDetector | null =>
        config.redaction.url === undefined
          ? null
          : new RedactorSidecarClient({
              baseUrl: config.redaction.url,
              token: config.redaction.token,
              timeoutMs: config.redaction.timeoutMs,
            }),
    },
    {
      provide: InferenceEngine,
      inject: [CapabilityRegistry, GATEWAY_CLIENT, USAGE_LEDGER, INFERENCE_OPTIONS, PII_DETECTOR, APP_CONFIG],
      useFactory: (
        registry: CapabilityRegistry,
        gateway: GatewayClient,
        ledger: PostgresUsageLedger,
        options: InferenceOptions,
        detector: PiiDetector | null,
        config: AppConfig,
      ) =>
        new InferenceEngine(
          registry,
          gateway,
          ledger,
          options,
          new Redactor(detector ?? undefined, {
            scoreThreshold: config.redaction.scoreThreshold,
            minOcrConfidence: config.redaction.minOcrConfidence,
            maxPages: config.redaction.maxPages,
          }),
        ),
    },
    DataPlaneAccess,
    DataPlaneLifecycle,
  ],
  exports: [InferenceEngine, CapabilityRegistry, SNAPSHOT_READER, USAGE_LEDGER],
})
export class DataPlaneModule {}
