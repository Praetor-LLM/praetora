import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { type AuditEvent, AuditEventRepository } from '../audit/index.js';
import { type ApiErrorPayload } from '../common/http/api-error.js';
import { type RequestContext } from '../platform-auth/index.js';
import {
  TenancyRepository,
  AuthorizationService,
  type PlatformAction,
  tenantScopeFromContext,
  type AdministrativeReportScope,
  reportProductId,
  type TenantScope,
} from '../tenancy/index.js';
import { type BillingPolicy, BillingPolicyRepository } from './billing-policy.repository.js';
import {
  type GroupBy,
  type LogicalRequest,
  type Payer,
  type AdminGroupBy,
  type ReportScope,
  type StoredAttempt,
  UsageLedgerRepository,
  type UsageSummaryRow,
} from './usage-ledger.repository.js';

// Platform defaults when neither customer nor product sets a billing policy (ADR 0006): with BYOK
// the credential owner's provider account is billed directly; platform-managed keys are a
// platform cost. These are policy defaults, not inferences: products can change them.
export const DEFAULT_PAYERS: Readonly<Record<'customer_byok' | 'platform_managed', Payer>> = {
  customer_byok: 'provider_direct',
  platform_managed: 'platform',
};

export interface UsageReportQuery {
  readonly from: Date;
  readonly to: Date;
  readonly groupBy: readonly GroupBy[];
  // Product-level callers only: one customer, or '*' for all customers (needs a grant).
  readonly customerTenantId?: string;
}

// Usage reports, billing policy and audit access (ADR 0007). The ledger is written only
// by the data plane (ADR 0023); everything here reads it, tenant-scoped and access-controlled.
@Injectable()
export class UsageService {
  constructor(
    private readonly tenancy: TenancyRepository,
    private readonly ledger: UsageLedgerRepository,
    private readonly billing: BillingPolicyRepository,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditEventRepository,
  ) {}

  // ---- billing policy -------------------------------------------------------------------

  async billingPolicy(ctx: RequestContext) {
    const scope = await this.policyScope(ctx, 'usage:read');
    const own = await this.billing.get(scope);
    const product = await this.tenancy.runtimeProduct(scope.productTenantId);
    return {
      level: scope.customerTenantId === null ? ('product' as const) : ('customer' as const),
      policy: own === undefined ? null : { byokPayer: own.byokPayer, platformManagedPayer: own.platformManagedPayer },
      defaults:
        product?.organization.id === 'default' && product.platformFunding
          ? DEFAULT_PAYERS
          : { ...DEFAULT_PAYERS, platform_managed: 'product_tenant' as const },
    };
  }

  async putBillingPolicy(ctx: RequestContext, policy: BillingPolicy) {
    const scope = await this.policyScope(ctx, 'billing:manage');
    if (ctx.principal.kind !== 'console_user' || ctx.principal.canAssignPayer !== true)
      throw new ForbiddenException({ code: 'payer_assignment_denied', message: 'Installation authority required' });
    if (
      (policy.byokPayer === 'platform' || policy.platformManagedPayer === 'platform') &&
      !(await this.tenancy.runtimeProduct(scope.productTenantId))?.platformFunding
    )
      throw new ForbiddenException({ code: 'funding_disabled', message: 'Organization platform funding is disabled' });
    await this.billing.put(scope, policy);
    await this.audit.append(scope, {
      action: 'billing_policy.updated',
      targetType: 'billing_policy',
      targetId: null,
      outcome: 'success',
      actorId: ctx.actorId,
      apiKeyId: ctx.principal.apiKeyId,
      correlationId: ctx.correlationId,
      metadata: {
        byok_payer: policy.byokPayer ?? 'inherit',
        platform_managed_payer: policy.platformManagedPayer ?? 'inherit',
      },
    });
    return this.billingPolicy(ctx);
  }

  // ---- reporting --------------------------------------------------------------------------

  // Platform administration only (ADR 0020): usage of one product (every customer and
  // resource) or of the whole platform. No tenant authorization happens here; the admin API
  // authorizes the administrator before calling.
  async operatorSummary(
    scope: AdministrativeReportScope,
    period: { from: Date; to: Date },
    groupBy: readonly AdminGroupBy[],
  ): Promise<{ rows: UsageSummaryRow[]; requestsWithoutUsage: number }> {
    const productTenantId = reportProductId(scope);
    const report: ReportScope =
      productTenantId === null ? { kind: 'platform' } : { kind: 'productAll', productTenantId };
    const [rows, requestsWithoutUsage] = await Promise.all([
      this.ledger.summary(report, period, groupBy),
      this.ledger.countWithoutUsage(report, period),
    ]);
    return { rows, requestsWithoutUsage };
  }

  async summary(
    ctx: RequestContext,
    query: UsageReportQuery,
  ): Promise<{ rows: UsageSummaryRow[]; requestsWithoutUsage: number }> {
    const report = await this.reportScope(ctx, query.customerTenantId);
    const period = { from: query.from, to: query.to };
    const [rows, requestsWithoutUsage] = await Promise.all([
      this.ledger.summary(report, period, query.groupBy),
      this.ledger.countWithoutUsage(report, period),
    ]);
    return { rows, requestsWithoutUsage };
  }

  async listRequests(ctx: RequestContext, options: { limit?: number; before?: Date }): Promise<LogicalRequest[]> {
    await this.authz.authorizeOrThrow(ctx, 'usage:read');
    return this.ledger.list(tenantScopeFromContext(ctx), options);
  }

  async getRequest(ctx: RequestContext, id: string): Promise<{ request: LogicalRequest; attempts: StoredAttempt[] }> {
    await this.authz.authorizeOrThrow(ctx, 'usage:read');
    const found = await this.ledger.get(tenantScopeFromContext(ctx), id);
    if (found === undefined) {
      const payload: ApiErrorPayload = { code: 'not_found', message: 'Resource not found' };
      throw new NotFoundException(payload);
    }
    return found;
  }

  async auditEvents(ctx: RequestContext, options: { limit?: number; before?: Date }): Promise<AuditEvent[]> {
    await this.authz.authorizeOrThrow(ctx, 'audit:read');
    return this.audit.list(tenantScopeFromContext(ctx), options);
  }

  private async reportScope(ctx: RequestContext, customerTenantId: string | undefined): Promise<ReportScope> {
    await this.authz.authorizeOrThrow(ctx, 'usage:read');
    if (customerTenantId === undefined) return { kind: 'exact', scope: tenantScopeFromContext(ctx) };
    if (ctx.customerTenantId !== null || ctx.resourceScope !== null) {
      throw badReport('customerTenantId can only be used by product-level callers');
    }
    if (customerTenantId === '*') {
      const access = await this.authz.productWideAccess(ctx, 'usage:read');
      if (access === undefined) throw notFound();
      return { kind: 'product', productTenantId: ctx.productTenantId, includeResources: access.includeResources };
    }
    // Explicit grant required (hierarchy grants nothing); denial looks like a missing customer.
    await this.authz.authorizeOrThrow(ctx, 'usage:read', {
      productTenantId: ctx.productTenantId,
      customerTenantId,
      resourceScope: null,
    });
    const resources = await this.authz.authorize(ctx, 'usage:read', {
      productTenantId: ctx.productTenantId,
      customerTenantId,
      resourceScope: { type: 'any', id: 'any' },
    });
    return {
      kind: 'customer',
      productTenantId: ctx.productTenantId,
      customerTenantId,
      includeResources: resources.allowed,
    };
  }

  private async policyScope(ctx: RequestContext, action: PlatformAction): Promise<TenantScope> {
    await this.authz.authorizeOrThrow(ctx, action);
    if (ctx.resourceScope !== null) throw badReport('Billing policies are set at product or customer tenant level');
    return tenantScopeFromContext(ctx);
  }
}

function badReport(message: string): BadRequestException {
  const payload: ApiErrorPayload = { code: 'bad_request', message };
  return new BadRequestException(payload);
}

function notFound(): NotFoundException {
  const payload: ApiErrorPayload = { code: 'not_found', message: 'Resource not found' };
  return new NotFoundException(payload);
}
