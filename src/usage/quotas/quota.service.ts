import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { countLiveLeases, quotaWindowBounds, usageCounters } from '../../data-plane/index.js';
import { AuditEventRepository } from '../../audit/index.js';
import { type ApiErrorPayload } from '../../common/http/api-error.js';
import { DATABASE, type Database, ownerScopeWhere } from '../../database/index.js';
import { type RequestContext } from '../../platform-auth/index.js';
import {
  AuthorizationService,
  type PlatformAction,
  tenantScopeFromContext,
  type TenantScope,
  trustedProductScope,
} from '../../tenancy/index.js';
import { usageQuotas } from '../usage.schema.js';

export type QuotaWindow = 'day' | 'month';

export interface QuotaLimits {
  readonly maxRequests: number | null;
  readonly maxTokens: number | null;
  readonly maxConcurrent: number | null;
}

export interface QuotaStatus extends QuotaLimits {
  readonly window: QuotaWindow;
  readonly level: 'product' | 'customer';
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly requests: number;
  readonly tokens: number;
  // Requests running now at this level (live concurrency leases). Only scopes with a concurrency
  // limit take leases, so this is 0 without one.
  readonly concurrent: number;
}

// Platform quotas: configuration and status. Limits are compiled into policy snapshots
// and enforced by the data plane (ADR 0023) from the same usage counters shown here.
@Injectable()
export class QuotaService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditEventRepository,
  ) {}

  // Quotas that apply to the caller (product-wide and, for customer callers, the customer's) and
  // current consumption.
  async statuses(ctx: RequestContext, now: Date = new Date()): Promise<QuotaStatus[]> {
    const product = trustedProductScope(ctx.productTenantId);
    const scopes: { scope: TenantScope; level: 'product' | 'customer' }[] = [{ scope: product, level: 'product' }];
    if (ctx.customerTenantId !== null) {
      scopes.push({ scope: tenantScopeFromContext({ ...ctx, resourceScope: null }), level: 'customer' });
    }
    const statuses: QuotaStatus[] = [];
    for (const { scope, level } of scopes) {
      const rows = await this.db.select().from(usageQuotas).where(ownerScopeWhere(usageQuotas, scope));
      for (const row of rows) {
        const window = row.window as QuotaWindow;
        const [start, end] = windowBounds(window, now);
        const consumption = await this.consumption(
          ctx.productTenantId,
          level === 'customer' ? ctx.customerTenantId : null,
          window,
          start,
        );
        statuses.push({
          window,
          level,
          windowStart: start.toISOString(),
          windowEnd: end.toISOString(),
          maxRequests: row.maxRequests,
          maxTokens: row.maxTokens,
          maxConcurrent: row.maxConcurrent,
          ...consumption,
        });
      }
    }
    return statuses;
  }

  async view(ctx: RequestContext): Promise<QuotaStatus[]> {
    await this.authz.authorizeOrThrow(ctx, 'usage:read');
    return this.statuses(ctx);
  }

  // Sets (or with all limits null, removes) the quota at the caller's level for a window.
  async put(ctx: RequestContext, window: QuotaWindow, limits: QuotaLimits): Promise<QuotaStatus[]> {
    const scope = await this.ownerScope(ctx, 'billing:manage');
    const remove = limits.maxRequests === null && limits.maxTokens === null && limits.maxConcurrent === null;
    const where = and(ownerScopeWhere(usageQuotas, scope), eq(usageQuotas.window, window));
    if (remove) {
      await this.db.delete(usageQuotas).where(where);
    } else {
      const updated = await this.db
        .update(usageQuotas)
        .set({ ...limits, updatedAt: sql`now()` })
        .where(where)
        .returning({ id: usageQuotas.id });
      if (updated.length === 0) {
        await this.db
          .insert(usageQuotas)
          .values({
            productTenantId: scope.productTenantId,
            customerTenantId: scope.customerTenantId,
            resourceType: null,
            resourceId: null,
            window,
            ...limits,
          })
          .onConflictDoNothing();
        // A concurrent insert won the unique index; apply our limits on top.
        await this.db
          .update(usageQuotas)
          .set({ ...limits, updatedAt: sql`now()` })
          .where(where);
      }
    }
    await this.audit.append(scope, {
      action: remove ? 'quota.removed' : 'quota.updated',
      targetType: 'quota',
      targetId: window,
      outcome: 'success',
      actorId: ctx.actorId,
      apiKeyId: ctx.principal.apiKeyId,
      correlationId: ctx.correlationId,
      metadata: {
        // Keys avoid "token": audit metadata rejects secret-looking names. -1 = unlimited.
        limit_requests: limits.maxRequests ?? -1,
        limit_usage_units: limits.maxTokens ?? -1,
        limit_concurrent: limits.maxConcurrent ?? -1,
      },
    });
    return this.statuses(ctx);
  }

  // Consumption as the data plane counts it (usage_counters, written with the ledger).
  private async consumption(
    productTenantId: string,
    customerTenantId: string | null,
    window: QuotaWindow,
    start: Date,
  ) {
    const [row] = await this.db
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
    const concurrent = await countLiveLeases(this.db, productTenantId, customerTenantId);
    return { requests: Number(row?.requests ?? 0), tokens: Number(row?.tokens ?? 0), concurrent };
  }

  private async ownerScope(ctx: RequestContext, action: PlatformAction): Promise<TenantScope> {
    await this.authz.authorizeOrThrow(ctx, action);
    if (ctx.resourceScope !== null) {
      const payload: ApiErrorPayload = {
        code: 'bad_request',
        message: 'Quotas are set at product or customer tenant level',
      };
      throw new BadRequestException(payload);
    }
    return tenantScopeFromContext(ctx);
  }
}

// UTC calendar day or month containing `now`.
export const windowBounds = quotaWindowBounds;

export interface QuotaRow extends QuotaLimits {
  readonly customerTenantId: string | null;
  readonly window: QuotaWindow;
}

// Every quota of a product (product- and customer-level), for the policy snapshot compiler.
export async function listProductQuotas(db: Database, productTenantId: string): Promise<QuotaRow[]> {
  const rows = await db.select().from(usageQuotas).where(eq(usageQuotas.productTenantId, productTenantId));
  return rows.map((row) => ({
    customerTenantId: row.customerTenantId,
    window: row.window as QuotaWindow,
    maxRequests: row.maxRequests,
    maxTokens: row.maxTokens,
    maxConcurrent: row.maxConcurrent,
  }));
}
