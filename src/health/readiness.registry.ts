import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/index.js';

// A dependency the service needs before it can take traffic (e.g. the database).
// Modules register their checks from `onModuleInit`.
export interface ReadinessCheck {
  readonly name: string;
  check(signal: AbortSignal): Promise<void>;
}

export type CheckStatus = 'ok' | 'failed' | 'timeout';

export interface ReadinessReport {
  readonly status: 'ok' | 'error';
  readonly checks: Readonly<Record<string, CheckStatus>>;
}

@Injectable()
export class ReadinessRegistry {
  private readonly logger = new Logger(ReadinessRegistry.name);
  private readonly checks = new Map<string, ReadinessCheck>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  register(check: ReadinessCheck): void {
    if (this.checks.has(check.name)) throw new Error(`Readiness check "${check.name}" is already registered`);
    this.checks.set(check.name, check);
  }

  // Runs all checks in parallel, each bounded by the configured timeout. Failure details are
  // logged server-side only; the report exposes status per check, not error messages.
  async evaluate(): Promise<ReadinessReport> {
    const entries = await Promise.all([...this.checks.values()].map(async (c) => [c.name, await this.run(c)] as const));
    const checks = Object.fromEntries(entries);
    return { status: entries.every(([, s]) => s === 'ok') ? 'ok' : 'error', checks };
  }

  private async run(check: ReadinessCheck): Promise<CheckStatus> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<CheckStatus>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('timeout');
      }, this.config.readinessCheckTimeoutMs);
    });
    try {
      const result = await Promise.race([check.check(controller.signal).then((): CheckStatus => 'ok'), timeout]);
      if (result === 'timeout') this.logger.warn({ check: check.name }, 'Readiness check timed out');
      return result;
    } catch (err: unknown) {
      this.logger.warn({ check: check.name, err }, 'Readiness check failed');
      return 'failed';
    } finally {
      clearTimeout(timer);
    }
  }
}
