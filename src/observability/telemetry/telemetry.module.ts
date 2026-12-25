import { type DynamicModule, Inject, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import { type TelemetryHandle } from './otel-sdk.js';

const TELEMETRY_HANDLE = Symbol('TELEMETRY_HANDLE');

// Flushes and stops the OpenTelemetry SDK when Nest shuts down (SIGTERM via shutdown hooks).
@Injectable()
class TelemetryLifecycle implements OnApplicationShutdown {
  constructor(@Inject(TELEMETRY_HANDLE) private readonly handle: TelemetryHandle) {}

  async onApplicationShutdown(): Promise<void> {
    await this.handle.shutdown();
  }
}

@Module({})
export class TelemetryModule {
  static forRoot(handle: TelemetryHandle): DynamicModule {
    return {
      module: TelemetryModule,
      providers: [{ provide: TELEMETRY_HANDLE, useValue: handle }, TelemetryLifecycle],
    };
  }
}
