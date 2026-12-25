import { Body, Controller, Get, Param, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { type AuditEvent } from '../audit/index.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { Ctx, type RequestContext, RequireScopes } from '../platform-auth/index.js';
import { ID_PATTERN } from '../tenancy/index.js';
import { GROUP_BY, type LogicalRequest, type StoredAttempt } from './usage-ledger.repository.js';
import { UsageService } from './usage.service.js';

const PAYERS = ['provider_direct', 'product_tenant', 'customer_tenant', 'platform'] as const;
const MAX_REPORT_DAYS = 366;

const summaryQuery = z
  .strictObject({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    groupBy: z
      .string()
      .optional()
      .transform((v) => (v === undefined || v === '' ? [] : v.split(',')))
      .pipe(z.array(z.enum(GROUP_BY)).max(4)),
    customerTenantId: z.union([z.literal('*'), z.string().regex(ID_PATTERN)]).optional(),
  })
  .refine((q) => Date.parse(q.to) > Date.parse(q.from), { message: 'to must be after from', path: ['to'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= MAX_REPORT_DAYS * 86_400_000, {
    message: `period must be at most ${MAX_REPORT_DAYS} days`,
    path: ['to'],
  });

const pageQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
});

const billingPolicySchema = z.strictObject({
  byokPayer: z.enum(PAYERS).nullable().default(null),
  platformManagedPayer: z.enum(PAYERS).nullable().default(null),
});

function requestView(r: LogicalRequest) {
  return {
    id: r.id,
    correlationId: r.correlationId,
    status: r.status,
    errorCode: r.errorCode,
    capability: { id: r.capability, version: r.capabilityVersion },
    personalData: r.personalData,
    // Entity counts by type when PII was redacted before the gateway (ADR 0029); never values.
    redaction: r.redactionCounts === null ? null : { entities: r.redactionCounts },
    // What a web capability did (ADR 0032), counts only; null for model calls.
    units: r.unitCounts,
    prompt: r.promptName === null ? null : { name: r.promptName, version: r.promptVersion },
    model: r.modelId,
    provider: r.provider,
    credentialMode: r.credentialMode,
    payer: r.payer,
    customerTenantId: r.owner.customerTenantId,
    resourceScope: r.owner.resourceScope,
    actorId: r.actorId,
    attemptCount: r.attemptCount,
    usage: r.usage,
    cost: r.cost,
    latencyMs: r.latencyMs,
    billingPeriod: r.billingPeriod,
    startedAt: r.startedAt.toISOString(),
    completedAt: r.completedAt?.toISOString() ?? null,
  };
}

function attemptView(a: StoredAttempt) {
  return {
    attemptNumber: a.attemptNumber,
    model: a.modelId,
    provider: a.provider,
    outcome: a.outcome,
    durationMs: a.durationMs,
    usage: a.usage,
    providerRequestId: a.providerRequestId,
    startedAt: a.startedAt.toISOString(),
  };
}

function auditView(e: AuditEvent) {
  return {
    id: e.id,
    action: e.action,
    targetType: e.targetType,
    targetId: e.targetId,
    outcome: e.outcome,
    actorId: e.actorId,
    apiKeyId: e.apiKeyId,
    correlationId: e.correlationId,
    metadata: e.metadata,
    occurredAt: e.occurredAt.toISOString(),
  };
}

// Usage ledger reports, billing policy and audit trail (docs/usage-ledger.md).
@Controller()
export class UsageController {
  constructor(private readonly usage: UsageService) {}

  @Get('usage/summary')
  @RequireScopes('usage:read')
  async summary(
    @Ctx() ctx: RequestContext,
    @Query(new ZodValidationPipe(summaryQuery)) q: z.output<typeof summaryQuery>,
  ) {
    const result = await this.usage.summary(ctx, {
      from: new Date(q.from),
      to: new Date(q.to),
      groupBy: q.groupBy,
      ...(q.customerTenantId !== undefined && { customerTenantId: q.customerTenantId }),
    });
    return { from: q.from, to: q.to, groupBy: q.groupBy, ...result };
  }

  @Get('usage/requests')
  @RequireScopes('usage:read')
  async requests(@Ctx() ctx: RequestContext, @Query(new ZodValidationPipe(pageQuery)) q: z.output<typeof pageQuery>) {
    const rows = await this.usage.listRequests(ctx, {
      ...(q.limit !== undefined && { limit: q.limit }),
      ...(q.before !== undefined && { before: new Date(q.before) }),
    });
    return { requests: rows.map(requestView) };
  }

  @Get('usage/requests/:id')
  @RequireScopes('usage:read')
  async request(@Ctx() ctx: RequestContext, @Param('id') id: string) {
    const { request, attempts } = await this.usage.getRequest(ctx, id);
    return { ...requestView(request), attempts: attempts.map(attemptView) };
  }

  @Get('billing-policy')
  @RequireScopes('usage:read')
  billingPolicy(@Ctx() ctx: RequestContext) {
    return this.usage.billingPolicy(ctx);
  }

  @Put('billing-policy')
  @RequireScopes('billing:manage')
  putBillingPolicy(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(billingPolicySchema)) body: z.output<typeof billingPolicySchema>,
  ) {
    return this.usage.putBillingPolicy(ctx, body);
  }

  @Get('audit-events')
  @RequireScopes('audit:read')
  async auditEvents(
    @Ctx() ctx: RequestContext,
    @Query(new ZodValidationPipe(pageQuery)) q: z.output<typeof pageQuery>,
  ) {
    const events = await this.usage.auditEvents(ctx, {
      ...(q.limit !== undefined && { limit: q.limit }),
      ...(q.before !== undefined && { before: new Date(q.before) }),
    });
    return { events: events.map(auditView) };
  }
}
