import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gte, isNull, lt, sql, type SQL } from 'drizzle-orm';
import { DATABASE, type Database, ownerScopeWhere } from '../database/index.js';
import { type OwnerScope, type TenantScope } from '../tenancy/index.js';
import { aiAttempts, aiRequests, attemptTotalTokens } from './usage.schema.js';

export type RequestStatus = 'in_progress' | 'succeeded' | 'failed';
export type Payer = 'provider_direct' | 'product_tenant' | 'customer_tenant' | 'platform';
export type LedgerUsageSource = 'provider_reported' | 'gateway_reported' | 'platform_estimate' | 'unavailable';

export interface LedgerUsage {
  readonly source: LedgerUsageSource;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedInputTokens?: number;
}

export interface LogicalRequestFields {
  readonly id: string;
  readonly actorId: string | null;
  readonly apiKeyId: string | null;
  readonly correlationId: string;
  readonly idempotencyKey: string | null;
  readonly requestHash: string;
  readonly capability: string;
  readonly capabilityVersion: number;
  readonly promptName: string | null;
  readonly promptVersion: number | null;
  readonly personalData: boolean;
  readonly environment: string;
  readonly billingPeriod: string;
}

export interface LogicalRequest extends LogicalRequestFields {
  readonly owner: OwnerScope;
  // PII redaction counts by entity type (ADR 0029); null when the request was not redacted.
  readonly redactionCounts: Readonly<Record<string, number>> | null;
  readonly unitCounts: Readonly<Record<string, number>> | null;
  readonly status: RequestStatus;
  readonly errorCode: string | null;
  readonly modelId: string | null;
  readonly provider: string | null;
  readonly credentialId: string | null;
  readonly credentialMode: string | null;
  readonly credentialOwnerCustomerId: string | null;
  readonly payer: Payer | null;
  readonly attemptCount: number;
  readonly usage: LedgerUsage;
  readonly cost: { readonly micros: number; readonly currency: string; readonly source: string } | null;
  readonly latencyMs: number | null;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
}

export interface AttemptFields {
  readonly requestId: string;
  readonly attemptNumber: number;
  readonly modelId: string;
  readonly provider: string;
  readonly credentialId: string;
  readonly outcome: string;
  readonly durationMs: number;
  readonly usage: LedgerUsage;
  readonly providerRequestId: string | null;
  readonly startedAt: Date;
}

export interface StoredAttempt extends AttemptFields {
  readonly id: string;
}

// Where a report reads from: the caller's exact scope, one customer (optionally with its
// resource-scoped rows), or every customer of the product. Built only by UsageService after
// authorization.
export type ReportScope =
  | { readonly kind: 'exact'; readonly scope: TenantScope }
  | {
      readonly kind: 'customer';
      readonly productTenantId: string;
      readonly customerTenantId: string;
      readonly includeResources: boolean;
    }
  | { readonly kind: 'product'; readonly productTenantId: string; readonly includeResources: boolean }
  // Platform administration only (ADR 0020): every row of one product, or of all products.
  | { readonly kind: 'productAll'; readonly productTenantId: string }
  | { readonly kind: 'platform' };

export const GROUP_BY = [
  'capability',
  'model',
  'provider',
  'credentialMode',
  'payer',
  'billingPeriod',
  'customer',
  'status',
] as const;
export type GroupBy = (typeof GROUP_BY)[number];
// Administrators can also group by product; tenants never see other products.
export const ADMIN_GROUP_BY = [...GROUP_BY, 'product'] as const;
export type AdminGroupBy = (typeof ADMIN_GROUP_BY)[number];

export interface UsageSummaryRow {
  readonly group: Readonly<Partial<Record<AdminGroupBy, string | null>>>;
  readonly requests: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly attempts: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  // Attempts whose usage was not reported: the token totals above exclude them.
  readonly attemptsWithoutUsage: number;
}

// Read side of the usage ledger (ADR 0007, ADR 0023). The data plane is the only writer: it
// appends finished requests through its batched writer (docs/contracts/usage-ledger.md). Every
// method here takes a trusted scope and only reads.
@Injectable()
export class UsageLedgerRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async get(
    scope: TenantScope,
    id: string,
  ): Promise<{ request: LogicalRequest; attempts: StoredAttempt[] } | undefined> {
    if (!UUID.test(id)) return undefined;
    const [row] = await this.db
      .select()
      .from(aiRequests)
      .where(and(ownerScopeWhere(aiRequests, scope), eq(aiRequests.id, id)));
    if (row === undefined) return undefined;
    const attempts = await this.db
      .select()
      .from(aiAttempts)
      .where(and(ownerScopeWhere(aiAttempts, scope), eq(aiAttempts.requestId, id)))
      .orderBy(asc(aiAttempts.attemptNumber));
    return { request: toRequest(row), attempts: attempts.map(toAttempt) };
  }

  async list(scope: TenantScope, options: { limit?: number; before?: Date } = {}): Promise<LogicalRequest[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const rows = await this.db
      .select()
      .from(aiRequests)
      .where(
        options.before === undefined
          ? ownerScopeWhere(aiRequests, scope)
          : and(ownerScopeWhere(aiRequests, scope), lt(aiRequests.startedAt, options.before)),
      )
      .orderBy(desc(aiRequests.startedAt))
      .limit(limit);
    return rows.map(toRequest);
  }

  // Aggregates logical requests (counted once each) and their attempts (actual usage, every
  // attempt counted) for a period. Token totals come from attempts, so retries that consumed
  // tokens are accounted for while the request count stays logical.
  async summary(
    report: ReportScope,
    period: { from: Date; to: Date },
    groupBy: readonly AdminGroupBy[],
  ): Promise<UsageSummaryRow[]> {
    const columns: Record<AdminGroupBy, SQL> = {
      product: sql`r.product_tenant_id`,
      capability: sql`r.capability`,
      model: sql`r.model_id`,
      provider: sql`r.provider`,
      credentialMode: sql`r.credential_mode`,
      payer: sql`r.payer`,
      billingPeriod: sql`r.billing_period`,
      customer: sql`r.customer_tenant_id`,
      status: sql`r.status`,
    };
    const groups = groupBy.map((g) => columns[g]);
    const where = sql.join(
      [
        ...reportFilter(report),
        sql`r.started_at >= ${period.from.toISOString()}`,
        sql`r.started_at < ${period.to.toISOString()}`,
      ],
      sql` and `,
    );
    const aliased = groups.map((g, j) => sql`${g} as ${sql.raw(`g${j}`)}`);
    const selectGroups = groupBy.length === 0 ? sql`` : sql`${sql.join(aliased, sql`, `)}, `;
    const groupClause = groupBy.length === 0 ? sql`` : sql`group by ${sql.join(groups, sql`, `)}`;
    const result = await this.db.execute<Record<string, unknown>>(sql`
      select ${selectGroups}
        count(*)::int as requests,
        count(*) filter (where r.status = 'succeeded')::int as succeeded,
        count(*) filter (where r.status = 'failed')::int as failed,
        coalesce(sum(a.attempts), 0)::int as attempts,
        coalesce(sum(a.input_tokens), 0)::bigint as input_tokens,
        coalesce(sum(a.output_tokens), 0)::bigint as output_tokens,
        coalesce(sum(a.total_tokens), 0)::bigint as total_tokens,
        coalesce(sum(a.without_usage), 0)::int as attempts_without_usage
      from ai_requests r
      left join lateral (
        select count(*) as attempts,
          sum(input_tokens) as input_tokens,
          sum(output_tokens) as output_tokens,
          sum(${attemptTotalTokens}) as total_tokens,
          count(*) filter (where usage_source = 'unavailable') as without_usage
        from ai_attempts where request_id = r.id
      ) a on true
      where ${where}
      ${groupClause}
      order by requests desc
      limit 1000`);
    // node-postgres and PGlite both return { rows }.
    const rows = (result as { rows: Record<string, unknown>[] }).rows;
    return rows.map((row) => {
      const group: Partial<Record<AdminGroupBy, string | null>> = {};
      groupBy.forEach((g, j) => {
        const value = row[`g${j}`];
        group[g] = typeof value === 'string' || typeof value === 'number' ? String(value) : null;
      });
      return {
        group,
        requests: Number(row.requests),
        succeeded: Number(row.succeeded),
        failed: Number(row.failed),
        attempts: Number(row.attempts),
        inputTokens: Number(row.input_tokens),
        outputTokens: Number(row.output_tokens),
        totalTokens: Number(row.total_tokens),
        attemptsWithoutUsage: Number(row.attempts_without_usage),
      };
    });
  }

  // Reconciliation input: requests in a period whose successful attempt reported no usage.
  async countWithoutUsage(report: ReportScope, period: { from: Date; to: Date }): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(aiRequests)
      .where(
        and(
          eq(aiRequests.status, 'succeeded'),
          eq(aiRequests.usageSource, 'unavailable'),
          gte(aiRequests.startedAt, period.from),
          lt(aiRequests.startedAt, period.to),
          report.kind === 'exact'
            ? ownerScopeWhere(aiRequests, report.scope)
            : report.kind === 'platform'
              ? undefined
              : eq(aiRequests.productTenantId, report.productTenantId),
          report.kind === 'customer' ? eq(aiRequests.customerTenantId, report.customerTenantId) : undefined,
          (report.kind === 'customer' || report.kind === 'product') && !report.includeResources
            ? isNull(aiRequests.resourceType)
            : undefined,
        ),
      );
    return row?.n ?? 0;
  }
}

function reportFilter(report: ReportScope): SQL[] {
  if (report.kind === 'exact') {
    const s = report.scope;
    return [
      sql`r.product_tenant_id = ${s.productTenantId}`,
      s.customerTenantId === null
        ? sql`r.customer_tenant_id is null`
        : sql`r.customer_tenant_id = ${s.customerTenantId}`,
      s.resourceScope === null
        ? sql`r.resource_type is null and r.resource_id is null`
        : sql`r.resource_type = ${s.resourceScope.type} and r.resource_id = ${s.resourceScope.id}`,
    ];
  }
  if (report.kind === 'platform') return [sql`true`];
  const filters = [sql`r.product_tenant_id = ${report.productTenantId}`];
  if (report.kind === 'productAll') return filters;
  if (report.kind === 'customer') filters.push(sql`r.customer_tenant_id = ${report.customerTenantId}`);
  else filters.push(sql`r.customer_tenant_id is not null`);
  if (!report.includeResources) filters.push(sql`r.resource_type is null`);
  return filters;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function usageOf(row: {
  usageSource: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens?: number | null;
}): LedgerUsage {
  return {
    source: row.usageSource as LedgerUsageSource,
    ...(row.inputTokens !== null && { inputTokens: row.inputTokens }),
    ...(row.outputTokens !== null && { outputTokens: row.outputTokens }),
    ...(row.totalTokens !== null && { totalTokens: row.totalTokens }),
    ...(row.cachedInputTokens != null && { cachedInputTokens: row.cachedInputTokens }),
  };
}

function toRequest(row: typeof aiRequests.$inferSelect): LogicalRequest {
  return {
    id: row.id,
    owner: {
      productTenantId: row.productTenantId,
      customerTenantId: row.customerTenantId,
      resourceScope:
        row.resourceType === null || row.resourceId === null ? null : { type: row.resourceType, id: row.resourceId },
    },
    actorId: row.actorId,
    apiKeyId: row.apiKeyId,
    correlationId: row.correlationId,
    idempotencyKey: row.idempotencyKey,
    requestHash: row.requestHash,
    capability: row.capability,
    capabilityVersion: row.capabilityVersion,
    promptName: row.promptName,
    promptVersion: row.promptVersion,
    personalData: row.personalData,
    unitCounts: row.unitCounts,
    redactionCounts: row.redacted ? (row.redactionCounts ?? {}) : null,
    environment: row.environment,
    billingPeriod: row.billingPeriod,
    status: row.status as RequestStatus,
    errorCode: row.errorCode,
    modelId: row.modelId,
    provider: row.provider,
    credentialId: row.credentialId,
    credentialMode: row.credentialMode,
    credentialOwnerCustomerId: row.credentialOwnerCustomerId,
    payer: row.payer as Payer | null,
    attemptCount: row.attemptCount,
    usage: usageOf(row),
    cost:
      row.costMicros === null || row.costCurrency === null || row.costSource === null
        ? null
        : { micros: row.costMicros, currency: row.costCurrency, source: row.costSource },
    latencyMs: row.latencyMs,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
  };
}

function toAttempt(row: typeof aiAttempts.$inferSelect): StoredAttempt {
  return {
    id: row.id,
    requestId: row.requestId,
    attemptNumber: row.attemptNumber,
    modelId: row.modelId,
    provider: row.provider,
    credentialId: row.credentialId,
    outcome: row.outcome,
    durationMs: row.durationMs,
    usage: usageOf(row),
    providerRequestId: row.providerRequestId,
    startedAt: row.startedAt,
  };
}
