import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, inArray, lt, min, or, sql } from 'drizzle-orm';
import { DATABASE, type Database, ownerScopeWhere } from '../database/index.js';
import { type OwnerScope, type TenantScope } from '../tenancy/index.js';
import { jobs } from './jobs.schema.js';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type JobResult = Readonly<Record<string, string | number | boolean | null>>;

export interface Job {
  readonly id: string;
  readonly owner: OwnerScope;
  readonly type: string;
  readonly status: JobStatus;
  readonly payload: unknown;
  readonly payloadBytes: number;
  readonly result: JobResult | null;
  readonly errorCode: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly timeoutMs: number;
  readonly idempotencyKey: string | null;
  readonly contextRef: unknown;
  readonly correlationId: string;
  readonly cancelRequested: boolean;
  readonly runAfter: Date;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
}

export interface NewJob {
  readonly type: string;
  readonly payload: unknown;
  readonly payloadBytes: number;
  readonly maxAttempts: number;
  readonly timeoutMs: number;
  readonly idempotencyKey: string | null;
  readonly contextRef: unknown;
  readonly correlationId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A lease outlives the job timeout by this much before another worker may reclaim it.
export const LEASE_GRACE_MS = 30_000;

// Tenant-scoped job storage (ADR 0014). Methods taking a TenantScope are for API callers; the
// worker methods (claim, finish, reclaim) act on a job ID the worker itself claimed.
@Injectable()
export class JobRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  // Inserts a queued job. With an idempotency key already used for this type in this scope, the
  // existing job is returned (created: false) and nothing new is queued.
  async enqueue(scope: TenantScope, input: NewJob): Promise<{ created: boolean; job: Job }> {
    const [row] = await this.db
      .insert(jobs)
      .values({
        productTenantId: scope.productTenantId,
        customerTenantId: scope.customerTenantId,
        resourceType: scope.resourceScope?.type ?? null,
        resourceId: scope.resourceScope?.id ?? null,
        status: 'queued',
        ...input,
      })
      .onConflictDoNothing()
      .returning();
    if (row !== undefined) return { created: true, job: toJob(row) };
    const [existing] = await this.db
      .select()
      .from(jobs)
      .where(
        and(
          ownerScopeWhere(jobs, scope),
          eq(jobs.type, input.type),
          eq(jobs.idempotencyKey, input.idempotencyKey ?? ''),
        ),
      );
    if (existing === undefined) throw new Error('Job idempotency conflict without an existing job');
    return { created: false, job: toJob(existing) };
  }

  async get(scope: TenantScope, id: string): Promise<Job | undefined> {
    if (!UUID.test(id)) return undefined;
    const [row] = await this.db
      .select()
      .from(jobs)
      .where(and(ownerScopeWhere(jobs, scope), eq(jobs.id, id)));
    return row && toJob(row);
  }

  async list(scope: TenantScope, options: { limit?: number; before?: Date } = {}): Promise<Job[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = await this.db
      .select()
      .from(jobs)
      .where(
        options.before === undefined
          ? ownerScopeWhere(jobs, scope)
          : and(ownerScopeWhere(jobs, scope), lt(jobs.createdAt, options.before)),
      )
      .orderBy(desc(jobs.createdAt))
      .limit(limit);
    return rows.map(toJob);
  }

  // Queued → cancelled immediately (payload deleted); running → cancel requested (the worker
  // aborts the handler). Returns the job's new state, or undefined if not in this scope.
  async requestCancel(scope: TenantScope, id: string): Promise<Job | undefined> {
    if (!UUID.test(id)) return undefined;
    const [queued] = await this.db
      .update(jobs)
      .set({ status: 'cancelled', payload: null, cancelRequested: true, finishedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(ownerScopeWhere(jobs, scope), eq(jobs.id, id), eq(jobs.status, 'queued')))
      .returning();
    if (queued !== undefined) return toJob(queued);
    const [running] = await this.db
      .update(jobs)
      .set({ cancelRequested: true, updatedAt: sql`now()` })
      .where(and(ownerScopeWhere(jobs, scope), eq(jobs.id, id), eq(jobs.status, 'running')))
      .returning();
    return running ? toJob(running) : this.get(scope, id);
  }

  // ---- worker ---------------------------------------------------------------------------

  // Queued backlog of one product (count and payload bytes), for the enqueue cap.
  async queuedBacklog(productTenantId: string): Promise<{ count: number; bytes: number }> {
    const [row] = await this.db
      .select({ count: count(), bytes: sql<string>`coalesce(sum(${jobs.payloadBytes}), 0)` })
      .from(jobs)
      .where(and(eq(jobs.productTenantId, productTenantId), eq(jobs.status, 'queued')));
    return { count: row?.count ?? 0, bytes: Number(row?.bytes ?? 0) };
  }

  // Claims the next due job of a handled type (FOR UPDATE SKIP LOCKED) and leases it.
  async claim(workerId: string, types: readonly string[], now: Date = new Date()): Promise<Job | undefined> {
    if (types.length === 0) return undefined;
    const result = await this.db.execute<Record<string, unknown>>(sql`
      update jobs set
        status = 'running',
        attempts = attempts + 1,
        locked_by = ${workerId},
        locked_until = ${now.toISOString()}::timestamptz + make_interval(secs => (timeout_ms + ${LEASE_GRACE_MS}) / 1000.0),
        started_at = coalesce(started_at, ${now.toISOString()}::timestamptz),
        updated_at = ${now.toISOString()}::timestamptz
      where id = (
        select j.id from jobs j
        left join (
          select product_tenant_id,
                 count(*) filter (where status = 'running') as running,
                 max(started_at) as last_started
          from jobs
          where status = 'running' or started_at > ${now.toISOString()}::timestamptz - interval '1 hour'
          group by product_tenant_id
        ) r on r.product_tenant_id = j.product_tenant_id
        where j.status = 'queued' and j.run_after <= ${now.toISOString()}::timestamptz and not j.cancel_requested
          and j.type in (${sql.join(
            types.map((t) => sql`${t}`),
            sql`, `,
          )})
        -- Fair across products, not just across time: fewest running jobs first, then the product
        -- served least recently (round-robin even when jobs run one at a time), then the oldest due
        -- job. Work-conserving: an idle worker still takes any due job.
        order by coalesce(r.running, 0), r.last_started nulls first, j.run_after
        for update of j skip locked
        limit 1
      )
      returning id`);
    const id = (result as { rows: { id: string }[] }).rows[0]?.id;
    if (id === undefined) return undefined;
    const [row] = await this.db.select().from(jobs).where(eq(jobs.id, id));
    return row && toJob(row);
  }

  async isCancelRequested(id: string): Promise<boolean> {
    const [row] = await this.db.select({ c: jobs.cancelRequested }).from(jobs).where(eq(jobs.id, id));
    return row?.c ?? false;
  }

  // Terminal transitions clear the payload (raw content deleted when processing finishes).
  async finish(
    id: string,
    workerId: string,
    outcome: { status: 'succeeded'; result: JobResult } | { status: 'failed' | 'cancelled'; errorCode: string },
  ): Promise<boolean> {
    const rows = await this.db
      .update(jobs)
      .set({
        status: outcome.status,
        payload: null,
        result: outcome.status === 'succeeded' ? { ...outcome.result } : null,
        errorCode: outcome.status === 'succeeded' ? null : outcome.errorCode,
        lockedBy: null,
        lockedUntil: null,
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(jobs.id, id), eq(jobs.status, 'running'), eq(jobs.lockedBy, workerId)))
      .returning({ id: jobs.id });
    return rows.length > 0;
  }

  async retryLater(id: string, workerId: string, runAfter: Date, errorCode: string): Promise<boolean> {
    const rows = await this.db
      .update(jobs)
      .set({ status: 'queued', runAfter, errorCode, lockedBy: null, lockedUntil: null, updatedAt: sql`now()` })
      // A cancelled job must never return to the queue: claim() skips it forever and its payload
      // would never be cleared. The caller finishes it as cancelled instead.
      .where(
        and(eq(jobs.id, id), eq(jobs.status, 'running'), eq(jobs.lockedBy, workerId), eq(jobs.cancelRequested, false)),
      )
      .returning({ id: jobs.id });
    return rows.length > 0;
  }

  // Leases that expired (worker crash or hang): requeue, or fail terminally when out of attempts.
  async reclaimExpired(now: Date = new Date()): Promise<{ requeued: number; failed: number }> {
    const expired = and(eq(jobs.status, 'running'), lt(jobs.lockedUntil, now));
    // Cancellation wins over reclaim: finish cancelled jobs (payload cleared), including rows
    // left 'queued' with cancel_requested, which claim() never picks up.
    await this.db
      .update(jobs)
      .set({
        status: 'cancelled',
        payload: null,
        errorCode: 'cancelled',
        lockedBy: null,
        lockedUntil: null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(and(eq(jobs.cancelRequested, true), or(and(expired), eq(jobs.status, 'queued'))));
    const failed = await this.db
      .update(jobs)
      .set({
        status: 'failed',
        payload: null,
        errorCode: 'lease_expired',
        lockedBy: null,
        lockedUntil: null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(and(expired, sql`${jobs.attempts} >= ${jobs.maxAttempts}`))
      .returning({ id: jobs.id });
    const requeued = await this.db
      .update(jobs)
      .set({
        status: 'queued',
        runAfter: now,
        errorCode: 'lease_expired',
        lockedBy: null,
        lockedUntil: null,
        updatedAt: now,
      })
      .where(expired)
      .returning({ id: jobs.id });
    return { requeued: requeued.length, failed: failed.length };
  }

  // Queue health for metrics: depth and age of the oldest due job, across tenants (no content).
  async stats(now: Date = new Date()): Promise<{ queued: number; running: number; oldestQueuedAgeMs: number }> {
    const [row] = await this.db
      .select({ queued: count(), oldest: min(jobs.runAfter) })
      .from(jobs)
      .where(and(eq(jobs.status, 'queued'), lt(jobs.runAfter, now)));
    const [running] = await this.db
      .select({ n: count() })
      .from(jobs)
      .where(inArray(jobs.status, ['running']));
    return {
      queued: row?.queued ?? 0,
      running: running?.n ?? 0,
      oldestQueuedAgeMs: row?.oldest == null ? 0 : now.getTime() - new Date(row.oldest).getTime(),
    };
  }

  // For tests and maintenance: jobs of one type in any state, oldest first.
  async listByType(type: string): Promise<Job[]> {
    const rows = await this.db.select().from(jobs).where(eq(jobs.type, type)).orderBy(asc(jobs.createdAt));
    return rows.map(toJob);
  }
}

function toJob(row: typeof jobs.$inferSelect): Job {
  return {
    id: row.id,
    owner: {
      productTenantId: row.productTenantId,
      customerTenantId: row.customerTenantId,
      resourceScope:
        row.resourceType === null || row.resourceId === null ? null : { type: row.resourceType, id: row.resourceId },
    },
    type: row.type,
    status: row.status as JobStatus,
    payload: row.payload,
    payloadBytes: row.payloadBytes,
    result: row.result,
    errorCode: row.errorCode,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    timeoutMs: row.timeoutMs,
    idempotencyKey: row.idempotencyKey,
    contextRef: row.contextRef,
    correlationId: row.correlationId,
    cancelRequested: row.cancelRequested,
    runAfter: row.runAfter,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}
