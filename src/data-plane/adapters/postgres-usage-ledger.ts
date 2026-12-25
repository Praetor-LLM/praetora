import { and, count, eq, gt, lte, sql } from 'drizzle-orm';
import { type Database, type DatabaseConnection } from '../../database/index.js';
import { platformMetrics } from '../../observability/telemetry/telemetry.js';
import {
  quotaWindowBounds,
  type QuotaWindow,
  recordTokens,
  USAGE_FLUSHED_CHANNEL,
  type UsageRecord,
} from '../contracts/usage-record.js';
import {
  type DispatchPolicy,
  type AdmissionRequest,
  type AdmissionResult,
  type Consumption,
  type UsageLedger,
} from '../core/ports.js';
import { aiAttempts, aiIdempotencyKeys, aiInflightLeases, aiRequests, usageCounters } from '../data-plane.schema.js';

export interface UsageWriterOptions {
  readonly flushMs: number;
  readonly batchSize: number;
  // Admission limit: past this many queued records, canRecord() is false.
  readonly queueLimit: number;
  readonly counterCacheMs: number;
}

export interface UsageWriterLogger {
  error(details: Record<string, unknown>, message: string): void;
}

const WINDOWS: readonly QuotaWindow[] = ['day', 'month'];
const MAX_RETRY_MS = 5_000;

// UsageLedger over Postgres (ADR 0023). Records are queued in memory and written in batches off
// the request path: final, append-only ai_requests + ai_attempts rows and usage_counters
// increments in one transaction. A failed batch stays at the head of the queue and is retried
// with backoff; nothing is dropped. Requests are refused (canRecord) while the queue is over its
// limit, and the queue is flushed on shutdown.
//
// Crash window: records still queued when the process dies are lost (at most one flush interval
// plus any backlog). This is the documented price of an asynchronous ledger.
export class PostgresUsageLedger implements UsageLedger {
  private readonly queue: UsageRecord[] = [];
  // Counter increments of queued records, by counter key, so quotas see them before the flush.
  private readonly pending = new Map<string, Consumption>();
  private readonly counters = new Map<string, { value: Consumption; expiresAt: number }>();
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;
  private retryMs = 0;
  private stopped = false;
  private readonly stopObserving = platformMetrics.observeLedger(() => ({
    depth: this.queue.length,
    age: this.queue.length ? Math.max(0, Date.now() - this.queue[0]!.completedAt.getTime()) : 0,
  }));

  constructor(
    private readonly connection: DatabaseConnection,
    private readonly options: UsageWriterOptions,
    private readonly logger?: UsageWriterLogger,
  ) {}

  // ---- UsageLedger --------------------------------------------------------------------------

  async canDispatch(
    productId: string,
    keyId: string | null,
    policy: DispatchPolicy,
  ): Promise<boolean | 'limit' | 'stale'> {
    const { organization, platformFunded, firstAttempt } = policy;
    const [row] = await this.connection.db
      .select({
        decision: sql<string>`admit_dispatch(${productId},${keyId},${organization.id},${organization.revision},${platformFunded},${firstAttempt})`,
      })
      .from(sql`(values(1)) as admission(dummy)`);
    if (row?.decision === 'stale' || row?.decision === 'limit') return row.decision;
    return row?.decision === 'allowed';
  }

  canRecord(): boolean {
    return this.queue.length < this.options.queueLimit;
  }

  record(record: UsageRecord): void {
    this.queue.push(record);
    for (const [key, delta] of counterDeltas(record)) addTo(this.pending, key, delta);
    if (this.queue.length >= this.options.batchSize) this.schedule(0);
    else this.schedule(this.options.flushMs);
  }

  async consumption(
    productTenantId: string,
    customerTenantId: string | null,
    window: QuotaWindow,
  ): Promise<Consumption> {
    const start = quotaWindowBounds(window, new Date())[0];
    const key = counterKey(productTenantId, customerTenantId ?? '', window, start);
    const cached = this.counters.get(key);
    let stored: Consumption;
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      stored = cached.value;
    } else {
      const [row] = await this.connection.db
        .select({ requests: usageCounters.requests, tokens: usageCounters.tokens })
        .from(usageCounters)
        .where(
          and(
            eq(usageCounters.productTenantId, productTenantId),
            eq(usageCounters.customerKey, customerTenantId ?? ''),
            eq(usageCounters.window, window),
            eq(usageCounters.windowStart, start),
          ),
        );
      stored = { requests: Number(row?.requests ?? 0), tokens: Number(row?.tokens ?? 0) };
      if (this.options.counterCacheMs > 0) {
        this.counters.set(key, { value: stored, expiresAt: Date.now() + this.options.counterCacheMs });
      }
    }
    const local = this.pending.get(key);
    return { requests: stored.requests + (local?.requests ?? 0), tokens: stored.tokens + (local?.tokens ?? 0) };
  }

  // Concurrency: one shared count per scope in ai_inflight_leases. A transaction-level advisory
  // lock per limited level (product before customer, so two admissions never wait on each other in
  // opposite order) serializes admissions to the scope across every process; the count runs after
  // the lock, so it sees every lease committed before. Expired leases (a crashed process) do not
  // count. Scopes without a concurrency limit take no lease and no lock.
  async admit(request: AdmissionRequest): Promise<AdmissionResult> {
    const customerKey = request.customerTenantId ?? '';
    const productLimit = request.concurrency.product;
    const customerLimit = request.customerTenantId === null ? null : request.concurrency.customer;
    if (productLimit === null && customerLimit === null) {
      return (await this.claim(this.connection.db, request)) ?? { admitted: true, leased: false };
    }
    return this.connection.db.transaction(async (tx) => {
      if (productLimit !== null)
        await tx.execute(sql`select pg_advisory_xact_lock(${leaseLockKey(request.productTenantId)})`);
      if (customerLimit !== null) {
        await tx.execute(sql`select pg_advisory_xact_lock(${leaseLockKey(request.productTenantId, customerKey)})`);
      }
      const live = and(
        eq(aiInflightLeases.productTenantId, request.productTenantId),
        productLimit === null ? eq(aiInflightLeases.customerKey, customerKey) : undefined,
        gt(aiInflightLeases.expiresAt, sql`now()`),
      );
      const [counts] = await tx
        .select({
          product: count(),
          customer: sql<number>`count(*) filter (where ${aiInflightLeases.customerKey} = ${customerKey})`.mapWith(
            Number,
          ),
        })
        .from(aiInflightLeases)
        .where(live);
      const refused =
        productLimit !== null && (counts?.product ?? 0) >= productLimit
          ? 'product'
          : customerLimit !== null && (counts?.customer ?? 0) >= customerLimit
            ? 'customer'
            : undefined;
      if (refused !== undefined) {
        // Housekeeping on the rare path: leases left by crashed processes never count, but their
        // rows are removed here.
        await tx
          .delete(aiInflightLeases)
          .where(
            and(
              eq(aiInflightLeases.productTenantId, request.productTenantId),
              lte(aiInflightLeases.expiresAt, sql`now()`),
            ),
          );
        return { admitted: false, reason: 'concurrency', level: refused } as const;
      }
      const duplicate = await this.claim(tx, request);
      if (duplicate !== undefined) return duplicate;
      await tx.insert(aiInflightLeases).values({
        requestId: request.requestId,
        productTenantId: request.productTenantId,
        customerKey,
        expiresAt: sql`now() + ${request.leaseTtlMs} * interval '1 millisecond'`,
      });
      return { admitted: true, leased: true } as const;
    });
  }

  async releaseLease(requestId: string): Promise<void> {
    try {
      await this.connection.db.delete(aiInflightLeases).where(eq(aiInflightLeases.requestId, requestId));
    } catch (err: unknown) {
      this.logger?.error({ err }, 'Concurrency lease could not be released; it will expire');
    }
  }

  async renewLease(requestId: string, ttlMs: number): Promise<void> {
    try {
      await this.connection.db
        .update(aiInflightLeases)
        .set({ expiresAt: sql`now() + ${ttlMs} * interval '1 millisecond'` })
        .where(eq(aiInflightLeases.requestId, requestId));
    } catch (err: unknown) {
      this.logger?.error({ err }, 'Concurrency lease could not be renewed');
    }
  }

  // Claims the request's idempotency key; returns the refusal when the key was already used in
  // this exact scope, undefined otherwise (also when the request has no key).
  private async claim(db: Database, request: AdmissionRequest): Promise<AdmissionResult | undefined> {
    const claim = request.idempotency;
    if (claim === null) return undefined;
    const owner = {
      productTenantId: request.productTenantId,
      customerKey: request.customerTenantId ?? '',
      resourceKey: claim.resourceScope === null ? '' : `${claim.resourceScope.type}/${claim.resourceScope.id}`,
      idempotencyKey: claim.idempotencyKey,
    };
    const inserted = await db
      .insert(aiIdempotencyKeys)
      .values({ ...owner, requestId: request.requestId, requestHash: claim.requestHash })
      .onConflictDoNothing()
      .returning({ requestId: aiIdempotencyKeys.requestId });
    if (inserted.length > 0) return undefined;
    const [existing] = await db
      .select({ requestId: aiIdempotencyKeys.requestId, requestHash: aiIdempotencyKeys.requestHash })
      .from(aiIdempotencyKeys)
      .where(
        and(
          eq(aiIdempotencyKeys.productTenantId, owner.productTenantId),
          eq(aiIdempotencyKeys.customerKey, owner.customerKey),
          eq(aiIdempotencyKeys.resourceKey, owner.resourceKey),
          eq(aiIdempotencyKeys.idempotencyKey, owner.idempotencyKey),
        ),
      );
    if (existing === undefined) throw new Error('Idempotency claim conflict without an existing claim');
    return {
      admitted: false,
      reason: 'duplicate',
      requestId: existing.requestId,
      sameRequest: existing.requestHash === claim.requestHash,
    };
  }

  // ---- writer -------------------------------------------------------------------------------

  queued(): number {
    return this.queue.length;
  }

  // Writes everything queued so far (tests, shutdown). Rejects if a batch keeps failing.
  async flush(maxAttempts = 3): Promise<void> {
    let failures = 0;
    while (this.queue.length > 0) {
      try {
        await this.flushOnce();
      } catch (err: unknown) {
        if (++failures >= maxAttempts) throw err;
      }
    }
  }

  async stop(): Promise<void> {
    this.stopObserving();
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.flushing?.catch(() => undefined);
    await this.flush(5).catch((err: unknown) => {
      this.logger?.error({ err, queued: this.queue.length }, 'Usage records could not be written at shutdown');
    });
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.flushing !== undefined) return;
    if (this.timer !== undefined) {
      if (delayMs > 0) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.background();
      },
      Math.max(delayMs, this.retryMs),
    );
    this.timer.unref();
  }

  private async background(): Promise<void> {
    try {
      await this.flushOnce();
      this.retryMs = 0;
    } catch (err: unknown) {
      this.retryMs = Math.min(Math.max(this.retryMs * 2, 100), MAX_RETRY_MS);
      this.logger?.error({ err, queued: this.queue.length }, 'Usage batch write failed; retrying');
    }
    if (this.queue.length > 0) this.schedule(this.queue.length >= this.options.batchSize ? 0 : this.options.flushMs);
  }

  private flushOnce(): Promise<void> {
    this.flushing ??= this.writeBatch().finally(() => (this.flushing = undefined));
    return this.flushing;
  }

  private async writeBatch(): Promise<void> {
    const batch = this.queue.slice(0, this.options.batchSize);
    if (batch.length === 0) return;
    let rejected = false;
    try {
      await this.connection.db.transaction(async (tx) => {
        // Idempotent: a batch retried after an unacknowledged commit inserts nothing twice, and
        // only newly inserted requests are counted.
        const inserted = await tx
          .insert(aiRequests)
          .values(batch.map(requestRow))
          .onConflictDoNothing({ target: aiRequests.id })
          .returning({ id: aiRequests.id });
        const fresh = new Set(inserted.map((r) => r.id));
        const written = batch.filter((r) => fresh.has(r.id));
        const attempts = written.flatMap(attemptRows);
        if (attempts.length > 0) await tx.insert(aiAttempts).values(attempts).onConflictDoNothing();
        const deltas = new Map<string, Consumption & { row: CounterRow }>();
        for (const record of written) {
          for (const [key, delta, row] of counterDeltas(record)) {
            const current = deltas.get(key);
            deltas.set(key, {
              row,
              requests: (current?.requests ?? 0) + delta.requests,
              tokens: (current?.tokens ?? 0) + delta.tokens,
            });
          }
        }
        if (deltas.size > 0) {
          await tx
            .insert(usageCounters)
            .values([...deltas.values()].map((d) => ({ ...d.row, requests: d.requests, tokens: d.tokens })))
            .onConflictDoUpdate({
              target: [
                usageCounters.productTenantId,
                usageCounters.customerKey,
                usageCounters.window,
                usageCounters.windowStart,
              ],
              set: {
                requests: sql`${usageCounters.requests} + excluded.requests`,
                tokens: sql`${usageCounters.tokens} + excluded.tokens`,
              },
            });
        }
        rejected = written.some((r) => r.rejectedCredentialId !== null);
      });
    } catch (err: unknown) {
      platformMetrics.usageFlush('error');
      throw err;
    }
    platformMetrics.usageFlush('success');
    platformMetrics.ledgerLag(Date.now() - batch[0]!.completedAt.getTime());
    this.queue.splice(0, batch.length);
    for (const record of batch) {
      for (const [key, delta] of counterDeltas(record)) {
        addTo(this.pending, key, { requests: -delta.requests, tokens: -delta.tokens });
        this.counters.delete(key);
      }
    }
    // Lets the control plane mark rejected provider credentials invalid promptly.
    if (rejected) await this.connection.notify(USAGE_FLUSHED_CHANNEL, '{"v":1}').catch(() => undefined);
  }
}

// Live concurrency leases of a product (all its requests) or of one customer.
export async function countLiveLeases(
  db: Database,
  productTenantId: string,
  customerTenantId: string | null,
): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(aiInflightLeases)
    .where(
      and(
        eq(aiInflightLeases.productTenantId, productTenantId),
        customerTenantId === null ? undefined : eq(aiInflightLeases.customerKey, customerTenantId),
        gt(aiInflightLeases.expiresAt, sql`now()`),
      ),
    );
  return row?.n ?? 0;
}

// Advisory lock key of a lease scope (64-bit hash; a collision only serializes two scopes).
function leaseLockKey(productTenantId: string, customerKey?: string): ReturnType<typeof sql> {
  const scope = customerKey === undefined ? productTenantId : `${productTenantId}/${customerKey}`;
  return sql`hashtextextended(${'praetor.lease:' + scope}, 0)`;
}

interface CounterRow {
  productTenantId: string;
  customerKey: string;
  window: QuotaWindow;
  windowStart: Date;
}

function counterKey(productTenantId: string, customerKey: string, window: QuotaWindow, start: Date): string {
  return `${productTenantId}|${customerKey}|${window}|${start.toISOString()}`;
}

// Each record counts once toward the product-wide counter and, for a customer, its own, in the
// day and month windows of its start time.
function counterDeltas(record: UsageRecord): [string, Consumption, CounterRow][] {
  const delta = { requests: 1, tokens: recordTokens(record) };
  const customers = record.customerTenantId === null ? [''] : ['', record.customerTenantId];
  const out: [string, Consumption, CounterRow][] = [];
  for (const window of WINDOWS) {
    const windowStart = quotaWindowBounds(window, record.startedAt)[0];
    for (const customerKey of customers) {
      out.push([
        counterKey(record.productTenantId, customerKey, window, windowStart),
        delta,
        { productTenantId: record.productTenantId, customerKey, window, windowStart },
      ]);
    }
  }
  return out;
}

function addTo(map: Map<string, Consumption>, key: string, delta: Consumption): void {
  const current = map.get(key) ?? { requests: 0, tokens: 0 };
  const next = { requests: current.requests + delta.requests, tokens: current.tokens + delta.tokens };
  if (next.requests === 0 && next.tokens === 0) map.delete(key);
  else map.set(key, next);
}

function requestRow(r: UsageRecord): typeof aiRequests.$inferInsert {
  return {
    id: r.id,
    productTenantId: r.productTenantId,
    customerTenantId: r.customerTenantId,
    resourceType: r.resourceType,
    resourceId: r.resourceId,
    actorId: r.actorId,
    apiKeyId: r.apiKeyId,
    correlationId: r.correlationId,
    idempotencyKey: r.idempotencyKey,
    requestHash: r.requestHash,
    capability: r.capability,
    capabilityVersion: r.capabilityVersion,
    promptName: r.promptName,
    promptVersion: r.promptVersion,
    personalData: r.personalData ?? false,
    redacted: r.redaction !== undefined,
    redactionCounts: r.redaction?.entities ?? null,
    unitCounts: r.unitCounts ?? null,
    environment: r.environment,
    billingPeriod: r.billingPeriod,
    status: r.status,
    errorCode: r.errorCode,
    modelId: r.modelId,
    provider: r.provider,
    credentialId: r.credentialId,
    credentialMode: r.credentialMode,
    credentialOwnerCustomerId: r.credentialOwnerCustomerId,
    payer: r.payer,
    attemptCount: r.attempts.length,
    usageSource: r.usageSource,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    totalTokens: r.totalTokens,
    latencyMs: r.latencyMs,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    recordVersion: r.recordVersion,
    rejectedCredentialId: r.rejectedCredentialId,
    rejectedCredentialOwnerCustomerId: r.rejectedCredentialOwnerCustomerId,
  };
}

function attemptRows(r: UsageRecord): (typeof aiAttempts.$inferInsert)[] {
  return r.attempts.map((a) => ({
    requestId: r.id,
    productTenantId: r.productTenantId,
    customerTenantId: r.customerTenantId,
    resourceType: r.resourceType,
    resourceId: r.resourceId,
    attemptNumber: a.attemptNumber,
    modelId: a.modelId,
    provider: a.provider,
    credentialId: a.credentialId,
    outcome: a.outcome,
    durationMs: a.durationMs,
    usageSource: a.usageSource,
    inputTokens: a.inputTokens,
    outputTokens: a.outputTokens,
    totalTokens: a.totalTokens,
    cachedInputTokens: a.cachedInputTokens,
    providerRequestId: a.providerRequestId,
    startedAt: a.startedAt,
    recordVersion: r.recordVersion,
  }));
}
