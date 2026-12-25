import { Get, HttpCode, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  AdminController,
  AdminCtx,
  adminErrors,
  type AdminPrincipal,
  AdminRepository,
  Client,
  type ClientInfo,
  RequireAdmin,
} from '../admin-auth/index.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { CredentialService } from '../credentials/index.js';
import { JobQueue } from '../jobs/index.js';
import { TenancyRepository } from '../tenancy/index.js';
import { ADMIN_GROUP_BY, UsageService } from '../usage/index.js';
import { AdminAuditor } from './admin-auditor.js';

const usageQuery = z
  .strictObject({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    groupBy: z
      .string()
      .optional()
      .transform((v) => (v === undefined || v === '' ? [] : v.split(',')))
      .pipe(z.array(z.enum(ADMIN_GROUP_BY)).max(4)),
  })
  .refine((q) => Date.parse(q.to) > Date.parse(q.from), { message: 'to must be after from', path: ['to'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 366 * 86_400_000, {
    message: 'period must be at most 366 days',
    path: ['to'],
  });

const auditQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
  actorAdminId: z.uuid().optional(),
});

// Platform-wide monitoring and operations (/v1/admin/platform/**, ADR 0020). Aggregates only:
// no prompts, documents, outputs or keys.
@AdminController('platform')
export class AdminPlatformController {
  constructor(
    private readonly tenancy: TenancyRepository,
    private readonly usage: UsageService,
    private readonly credentials: CredentialService,
    private readonly jobs: JobQueue,
    private readonly admins: AdminRepository,
    private readonly auditor: AdminAuditor,
  ) {}

  @Get('overview')
  @RequireAdmin('monitoring:read')
  async overview(@AdminCtx() actor: AdminPrincipal) {
    if (actor.authority.kind !== 'installation') throw adminErrors.forbidden();
    const now = Date.now();
    const day = { from: new Date(now - 86_400_000), to: new Date(now) };
    const week = { from: new Date(now - 7 * 86_400_000), to: new Date(now) };
    const [products, last24h, last7dByProduct, credentials, jobs, admins] = await Promise.all([
      this.tenancy.listProductTenants(actor.authority),
      this.usage.operatorSummary(actor.authority, day, []),
      this.usage.operatorSummary(actor.authority, week, ['product']),
      this.credentials.statusCounts(actor.authority),
      this.jobs.platformStats(),
      this.admins.list(),
    ]);
    const totals7d = last7dByProduct.rows.reduce(
      (t, r) => ({
        requests: t.requests + r.requests,
        failed: t.failed + r.failed,
        totalTokens: t.totalTokens + r.totalTokens,
      }),
      { requests: 0, failed: 0, totalTokens: 0 },
    );
    const d = last24h.rows[0];
    return {
      products: {
        total: products.length,
        active: products.filter((p) => p.status === 'active').length,
        suspended: products.filter((p) => p.status === 'suspended').length,
        customers: products.reduce((s, p) => s + p.customerCount, 0),
      },
      usage: {
        last24h: { requests: d?.requests ?? 0, failed: d?.failed ?? 0, totalTokens: d?.totalTokens ?? 0 },
        last7d: totals7d,
        topProducts7d: last7dByProduct.rows.slice(0, 10).map((r) => ({
          productTenantId: r.group.product ?? null,
          requests: r.requests,
          failed: r.failed,
          totalTokens: r.totalTokens,
        })),
      },
      credentialsByStatus: credentials,
      jobs,
      admins: {
        total: admins.length,
        active: admins.filter((a) => a.status === 'active').length,
        withoutMfa: admins.filter((a) => a.status === 'active' && a.totpSecret === null).length,
      },
    };
  }

  @Get('usage')
  @RequireAdmin('monitoring:read')
  async platformUsage(
    @AdminCtx() actor: AdminPrincipal,
    @Query(new ZodValidationPipe(usageQuery)) q: z.output<typeof usageQuery>,
  ) {
    if (actor.authority.kind !== 'installation') throw adminErrors.forbidden();
    const result = await this.usage.operatorSummary(
      actor.authority,
      { from: new Date(q.from), to: new Date(q.to) },
      q.groupBy,
    );
    return { from: q.from, to: q.to, groupBy: q.groupBy, ...result };
  }

  @Get('audit-events')
  @RequireAdmin('audit:read')
  async auditEvents(@Query(new ZodValidationPipe(auditQuery)) q: z.output<typeof auditQuery>) {
    const rows = await this.admins.listAudit({
      ...(q.limit !== undefined && { limit: q.limit }),
      ...(q.before !== undefined && { before: new Date(q.before) }),
      ...(q.actorAdminId !== undefined && { actorAdminId: q.actorAdminId }),
    });
    return {
      events: rows.map((e) => ({
        id: e.id,
        occurredAt: e.occurredAt.toISOString(),
        actorAdminId: e.actorAdminId,
        actorUsername: e.actorUsername,
        action: e.action,
        targetType: e.targetType,
        targetId: e.targetId,
        outcome: e.outcome,
        ipAddress: e.ipAddress,
        correlationId: e.correlationId,
        metadata: e.metadata,
      })),
    };
  }

  @Post('operations/credentials-reconcile')
  @HttpCode(200)
  @RequireAdmin('operations:run')
  async reconcile(@AdminCtx() actor: AdminPrincipal, @Client() client: ClientInfo) {
    const report = await this.credentials.reconcile();
    await this.auditor.record(actor, client, {
      action: 'credentials.reconciled',
      targetType: 'platform',
      targetId: null,
      scope: null,
      metadata: { marked_failed: report.markedFailed, deprovisioned: report.deprovisioned, errors: report.errors },
    });
    return report;
  }
}
