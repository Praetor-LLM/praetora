import { Global, Inject, Module, type OnApplicationBootstrap } from '@nestjs/common';
import { metrics } from '@opentelemetry/api';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { PlatformAuthModule } from '../platform-auth/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { JobHandlerRegistry, JobQueue, JobWorker } from './job-queue.js';
import { JobRepository } from './job.repository.js';
import { JobsController } from './jobs.controller.js';

// Durable jobs (ADR 0014). Global so capability modules can inject JobQueue and
// register handlers. The worker runs in the worker process (src/worker.ts), or in the API when
// JOBS_RUN_IN_API=true. Requires the global DatabaseModule.
@Global()
@Module({
  imports: [TenancyModule, PlatformAuthModule],
  controllers: [JobsController],
  providers: [JobRepository, JobHandlerRegistry, JobQueue, JobWorker],
  exports: [JobQueue, JobHandlerRegistry, JobWorker],
})
export class JobsModule implements OnApplicationBootstrap {
  constructor(
    private readonly worker: JobWorker,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.jobs.runInApi) this.worker.start();
  }
}

// Queue depth and oldest-job age as observable gauges (queried when metrics are collected).
export function registerQueueGauges(worker: JobWorker): void {
  const meter = metrics.getMeter('praetor-llm');
  let latest = { queued: 0, running: 0, oldestQueuedAgeMs: 0 };
  const refresh = () => {
    void worker
      .queueStats()
      .then((s) => {
        latest = s;
      })
      .catch(() => undefined);
  };
  meter.createObservableGauge('jobs.queue.depth', { description: 'Due queued jobs' }).addCallback((r) => {
    refresh();
    r.observe(latest.queued, { state: 'queued' });
    r.observe(latest.running, { state: 'running' });
  });
  meter
    .createObservableGauge('jobs.queue.oldest_age', { unit: 'ms', description: 'Age of the oldest due job' })
    .addCallback((r) => r.observe(latest.oldestQueuedAgeMs));
}
