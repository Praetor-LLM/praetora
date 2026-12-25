import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationShutdown,
  PayloadTooLargeException,
} from '@nestjs/common';
import { type ApiErrorPayload } from '../common/http/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { platformMetrics, withSpan } from '../observability/telemetry/telemetry.js';
import {
  type RequestContext,
  TenantContextRejectedError,
  toTrustedContextReference,
  TrustedContextRehydrator,
} from '../platform-auth/index.js';
import { AuthorizationService, tenantScopeFromContext } from '../tenancy/index.js';
import { type Job, JobRepository, type JobResult } from './job.repository.js';

// A failure the handler reports. `retryable` failures are retried with backoff up to the job's
// maxAttempts; the code is safe to show to the job owner (no content, no secrets).
export class JobError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(`Job failed: ${code}`, options);
    this.name = 'JobError';
  }
}

export interface JobHandler<TPayload = unknown> {
  readonly type: string;
  // Validates the stored payload (it is untrusted input to the worker).
  parse(payload: unknown): TPayload;
  // Runs with the re-validated context of the enqueuer. Must honour `signal` (timeout/cancel).
  handle(context: RequestContext, payload: TPayload, signal: AbortSignal, job: Job): Promise<JobResult>;
}

export interface EnqueueOptions {
  readonly type: string;
  readonly payload: unknown;
  readonly idempotencyKey?: string;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
}

// Registry filled by capability modules at startup (e.g. retrieval ingestion).
@Injectable()
export class JobHandlerRegistry {
  private readonly handlers = new Map<string, JobHandler>();

  register(handler: JobHandler): void {
    if (this.handlers.has(handler.type)) throw new Error(`Job handler already registered: ${handler.type}`);
    this.handlers.set(handler.type, handler);
  }

  get(type: string): JobHandler | undefined {
    return this.handlers.get(type);
  }

  types(): string[] {
    return [...this.handlers.keys()];
  }
}

// JobQueue port implementation (ADR 0014). Enqueue persists a trusted context reference, never
// trusted tenant fields from the payload; reads and cancellation re-authorize against the job's
// owner scope.
@Injectable()
export class JobQueue {
  constructor(
    private readonly repository: JobRepository,
    private readonly registry: JobHandlerRegistry,
    private readonly authz: AuthorizationService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // Platform administration only (ADR 0020): queue depth across all tenants. Counts, no payloads.
  platformStats(): Promise<{ queued: number; running: number; oldestQueuedAgeMs: number }> {
    return this.repository.stats();
  }

  // Callers (capability services) authorize the business action before enqueueing.
  async enqueue(ctx: RequestContext, options: EnqueueOptions): Promise<{ created: boolean; job: Job }> {
    if (this.registry.get(options.type) === undefined) throw new Error(`No job handler for type ${options.type}`);
    const serialized = JSON.stringify(options.payload ?? null);
    const payloadBytes = Buffer.byteLength(serialized);
    if (payloadBytes > this.config.jobs.maxPayloadBytes) {
      const payload: ApiErrorPayload = {
        code: 'payload_too_large',
        message: `Job payload exceeds ${this.config.jobs.maxPayloadBytes} bytes`,
      };
      throw new PayloadTooLargeException(payload);
    }
    // Admission control: one product must not fill the shared queue or table with content.
    const backlog = await this.repository.queuedBacklog(ctx.productTenantId);
    if (
      backlog.count >= this.config.jobs.maxQueuedPerProduct ||
      backlog.bytes + payloadBytes > this.config.jobs.maxQueuedBytesPerProduct
    ) {
      // `retryable` and `retryAfterMs` are read by the global exception filter (Retry-After header).
      const payload = {
        code: 'job_backlog_exceeded',
        message: 'Too many queued jobs for this product; retry after some have completed',
        retryable: true,
        retryAfterMs: 30_000,
      };
      throw new HttpException(payload, HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.repository.enqueue(tenantScopeFromContext(ctx), {
      type: options.type,
      payload: options.payload ?? null,
      payloadBytes,
      maxAttempts: options.maxAttempts ?? 3,
      timeoutMs: options.timeoutMs ?? 300_000,
      idempotencyKey: options.idempotencyKey ?? null,
      contextRef: toTrustedContextReference(ctx),
      correlationId: ctx.correlationId,
    });
  }

  async get(ctx: RequestContext, id: string): Promise<Job> {
    await this.authz.authorizeOrThrow(ctx, 'jobs:read');
    const job = await this.repository.get(tenantScopeFromContext(ctx), id);
    if (job === undefined) throw notFound();
    await this.authz.authorizeOrThrow(ctx, 'jobs:read', job.owner);
    return job;
  }

  async list(ctx: RequestContext, options: { limit?: number; before?: Date }): Promise<Job[]> {
    await this.authz.authorizeOrThrow(ctx, 'jobs:read');
    return this.repository.list(tenantScopeFromContext(ctx), options);
  }

  async cancel(ctx: RequestContext, id: string): Promise<Job> {
    await this.authz.authorizeOrThrow(ctx, 'jobs:manage');
    const job = await this.repository.requestCancel(tenantScopeFromContext(ctx), id);
    if (job === undefined) throw notFound();
    return job;
  }
}

// Executes queued jobs (the `worker` process, or the API when JOBS_RUN_IN_API=true). Logs job ID,
// type, attempts, payload size and status only.
@Injectable()
export class JobWorker implements OnApplicationShutdown {
  private readonly logger = new Logger(JobWorker.name);
  private readonly workerId = `worker-${randomUUID()}`;
  private running = false;
  private loops: Promise<void>[] = [];
  private readonly stopController = new AbortController();
  private lastReclaim = 0;

  constructor(
    private readonly repository: JobRepository,
    private readonly registry: JobHandlerRegistry,
    private readonly rehydrator: TrustedContextRehydrator,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loops = Array.from({ length: this.config.jobs.workerConcurrency }, () => this.loop());
    this.logger.log({ workerId: this.workerId, concurrency: this.config.jobs.workerConcurrency }, 'Job worker started');
  }

  // Stops claiming, aborts in-flight handlers' sleeps, and waits for current jobs to settle.
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.stopController.abort();
    await Promise.allSettled(this.loops);
    this.logger.log({ workerId: this.workerId }, 'Job worker stopped');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  // Claims and processes at most one job; returns false when none was due. Used by the loop and
  // by tests for deterministic execution.
  async runOnce(now: Date = new Date()): Promise<boolean> {
    if (Math.abs(now.getTime() - this.lastReclaim) > 30_000) {
      this.lastReclaim = now.getTime();
      const reclaimed = await this.repository.reclaimExpired(now);
      if (reclaimed.requeued + reclaimed.failed > 0) this.logger.warn(reclaimed, 'Reclaimed expired job leases');
    }
    const job = await this.repository.claim(this.workerId, this.registry.types(), now);
    if (job === undefined) return false;
    await this.process(job);
    return true;
  }

  async queueStats() {
    return this.repository.stats();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let worked = false;
      try {
        worked = await this.runOnce();
      } catch (err: unknown) {
        this.logger.error({ err }, 'Job worker iteration failed');
      }
      if (!worked && this.running) {
        await sleep(this.config.jobs.pollIntervalMs, undefined, { signal: this.stopController.signal }).catch(
          () => undefined,
        );
      }
    }
  }

  private async process(job: Job): Promise<void> {
    const handler = this.registry.get(job.type)!;
    const started = performance.now();
    const log = { jobId: job.id, type: job.type, attempt: job.attempts, payloadBytes: job.payloadBytes };
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(job.timeoutMs)]);
    const poll = setInterval(() => {
      void this.repository.isCancelRequested(job.id).then((requested) => {
        if (requested) cancel.abort(new DOMException('Job cancelled', 'AbortError'));
      });
    }, 1_000);

    await withSpan('job.run', { 'job.id': job.id, 'job.type': job.type, 'job.attempt': job.attempts }, async (span) => {
      let outcome: string;
      try {
        // Re-validate the enqueuer's context: revoked keys, suspended tenants and changed claims
        // stop the job here. Tenant fields in the payload are never used for authorization.
        const context = await this.rehydrator.rehydrate(job.contextRef);
        const payload = handler.parse(job.payload);
        const result = await handler.handle(context, payload, signal, job);
        await this.repository.finish(job.id, this.workerId, { status: 'succeeded', result });
        outcome = 'succeeded';
      } catch (err: unknown) {
        outcome = await this.handleFailure(job, err, cancel.signal.aborted, signal.aborted);
      } finally {
        clearInterval(poll);
      }
      span.setAttribute('job.state', outcome);
      platformMetrics.job(job.type, outcome, performance.now() - started);
      this.logger.log({ ...log, status: outcome, durationMs: Math.round(performance.now() - started) }, 'Job finished');
    });
  }

  private async handleFailure(job: Job, err: unknown, cancelled: boolean, aborted: boolean): Promise<string> {
    if (cancelled) {
      await this.repository.finish(job.id, this.workerId, { status: 'cancelled', errorCode: 'cancelled' });
      return 'cancelled';
    }
    if (err instanceof TenantContextRejectedError) {
      await this.repository.finish(job.id, this.workerId, {
        status: 'failed',
        errorCode: `context_rejected:${err.reason}`,
      });
      return 'failed';
    }
    const { code, retryable } = classify(err, aborted);
    if (retryable && job.attempts < job.maxAttempts) {
      const delay = Math.min(1_000 * 2 ** (job.attempts - 1), 300_000);
      const requeued = await this.repository.retryLater(job.id, this.workerId, new Date(Date.now() + delay), code);
      if (!requeued) {
        // Not requeued: a cancel arrived before the 1 s poll noticed (or the lease was lost, in
        // which case this finish is a no-op). Finish as cancelled so the payload is cleared.
        const cancelled = await this.repository.finish(job.id, this.workerId, {
          status: 'cancelled',
          errorCode: 'cancelled',
        });
        return cancelled ? 'cancelled' : 'retrying';
      }
      return 'retrying';
    }
    await this.repository.finish(job.id, this.workerId, { status: 'failed', errorCode: code });
    return 'failed';
  }
}

function classify(err: unknown, aborted: boolean): { code: string; retryable: boolean } {
  if (aborted) return { code: 'timeout', retryable: true };
  if (err instanceof JobError) return { code: err.code, retryable: err.retryable };
  const e = err as { code?: unknown; retryable?: unknown };
  // AiError and similar typed errors carry a safe code and retryability.
  if (typeof e.code === 'string' && typeof e.retryable === 'boolean') {
    return { code: e.code.slice(0, 64), retryable: e.retryable };
  }
  return { code: 'handler_error', retryable: false };
}

function notFound(): NotFoundException {
  const payload: ApiErrorPayload = { code: 'not_found', message: 'Resource not found' };
  return new NotFoundException(payload);
}
