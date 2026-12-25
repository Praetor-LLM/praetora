import { Body, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  ResourceAllocation,
  AdminController,
  AdminCtx,
  OrganizationRoute,
  adminErrors,
  type AdminPrincipal,
  Client,
  type ClientInfo,
  RequireAdmin,
  RequireStepUp,
} from '../admin-auth/index.js';
import { AuditEventRepository } from '../audit/index.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { CredentialService } from '../credentials/index.js';
import { ApiKeyRepository, type ApiKeySummary, InvalidApiKeyInputError } from '../platform-auth/index.js';
import {
  ALL_CUSTOMER_TENANTS,
  ID_PATTERN,
  PLATFORM_ACTIONS,
  RESOURCE_TYPE_PATTERN,
  type StoredAccessGrant,
  TenancyRepository,
} from '../tenancy/index.js';
import { ADMIN_GROUP_BY, UsageService } from '../usage/index.js';
import { AdminAuditor } from './admin-auditor.js';

const tenantId = z.string().regex(ID_PATTERN, 'must be letters, digits, ".", "_", ":" or "-" (max 128)');
const statusSchema = z.strictObject({ status: z.enum(['active', 'suspended']) });
const productSchema = z.strictObject({ id: tenantId });
const customerSchema = z.strictObject({ id: tenantId, parentCustomerTenantId: tenantId.nullable().default(null) });
const grantSchema = z.strictObject({
  // null: product-level callers.
  granteeCustomerTenantId: tenantId.nullable(),
  // null: product-level data; "*": every customer of the product.
  targetCustomerTenantId: z.union([tenantId, z.literal(ALL_CUSTOMER_TENANTS)]).nullable(),
  includeResourceScoped: z.boolean().default(false),
  actions: z.array(z.enum(PLATFORM_ACTIONS)).min(1).max(PLATFORM_ACTIONS.length),
});
const keySchema = z.strictObject({
  purpose: z.enum(['personal', 'service']).optional(),
  responsibleOwner: tenantId.optional(),
  name: z.string().regex(/^[\w .:-]{1,100}$/, 'must be 1-100 letters, digits, spaces, ".", ":", "_" or "-"'),
  scopes: z.array(z.enum(PLATFORM_ACTIONS)).min(1).max(PLATFORM_ACTIONS.length),
  // null: never expires. Short-lived keys are recommended for console users.
  expiresInDays: z.number().int().min(1).max(9999).nullable().default(90),
  allowedCustomerTenantIds: z.array(tenantId).max(500).nullable().default(null),
  allowedResourceTypes: z.array(z.string().regex(RESOURCE_TYPE_PATTERN)).max(100).nullable().default(null),
});
const pageQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
});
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

const productParam = new ZodValidationPipe(tenantId);

function keyView(k: ApiKeySummary) {
  return {
    keyId: k.keyId,
    purpose: k.purpose,
    responsibleOwner: k.responsibleOwner,
    issuerId: k.issuerId,
    name: k.name,
    scopes: k.scopes,
    status: k.status,
    expiresAt: k.expiresAt?.toISOString() ?? null,
    allowedCustomerTenantIds: k.allowedCustomerTenantIds,
    allowedResourceTypes: k.allowedResourceTypes,
    createdAt: k.createdAt.toISOString(),
    revokedAt: k.revokedAt?.toISOString() ?? null,
  };
}

function grantView(g: StoredAccessGrant) {
  return {
    id: g.id,
    granteeCustomerTenantId: g.granteeCustomerTenantId,
    targetCustomerTenantId: g.targetCustomerTenantId,
    includeResourceScoped: g.includeResourceScoped,
    actions: g.actions,
  };
}

// Tenant administration (/v1/admin/products/**, ADR 0020): everything the operator CLI does,
// plus per-product monitoring. Product IDs come from administrators, never from product keys.
@OrganizationRoute()
@AdminController('products')
export class AdminTenantsController {
  constructor(
    private readonly tenancy: TenancyRepository,
    private readonly apiKeys: ApiKeyRepository,
    private readonly credentials: CredentialService,
    private readonly usage: UsageService,
    private readonly tenantAudit: AuditEventRepository,
    private readonly auditor: AdminAuditor,
    private readonly capacity: ResourceAllocation,
  ) {}

  private async product(actor: AdminPrincipal, productId: string) {
    const product = await this.tenancy.resolveProduct(actor.authority, productId);
    if (product === undefined) throw adminErrors.notFound();
    return product;
  }

  // ---- products -----------------------------------------------------------------------------

  @Get()
  @RequireAdmin('tenants:read')
  async list(@AdminCtx() actor: AdminPrincipal) {
    const products = await this.tenancy.listProductTenants(actor.authority);
    const withKeys = await Promise.all(
      products.map(async (p) => ({
        id: p.id,
        ...(p.alias && { alias: p.alias }),
        status: p.status,
        customerCount: p.customerCount,
        activeKeyCount: (await this.apiKeys.list(p.scope)).filter((k) => k.status === 'active').length,
        createdAt: p.createdAt.toISOString(),
      })),
    );
    return { products: withKeys };
  }

  @Post()
  @RequireAdmin('tenants:manage')
  async create(
    @AdminCtx() actor: AdminPrincipal,
    @Body(new ZodValidationPipe(productSchema)) body: z.output<typeof productSchema>,
    @Client() client: ClientInfo,
  ) {
    const created = await this.capacity.product(actor.authority, body.id, {
      id: actor.admin.id,
      username: actor.admin.username,
      correlationId: client.correlationId,
    });
    if (created === null) throw adminErrors.capacity();
    if (created === undefined) {
      throw adminErrors.conflict('product_exists', 'A product tenant with this ID already exists');
    }
    const { product, scope } = created;
    await this.auditor.record(actor, client, {
      action: 'product_tenant.created',
      targetType: 'product_tenant',
      targetId: product.id,
      scope,
    });
    return product;
  }

  @Get(':productId')
  @RequireAdmin('tenants:read')
  async get(@AdminCtx() actor: AdminPrincipal, @Param('productId', productParam) productId: string) {
    const { product, scope } = await this.product(actor, productId);
    const [customers, keys, grants, credentials] = await Promise.all([
      this.tenancy.listCustomerTenants(scope),
      this.apiKeys.list(scope),
      this.tenancy.listAllGrants(scope),
      this.credentials.statusCounts(scope),
    ]);
    return {
      ...product,
      customerCount: customers.length,
      activeKeyCount: keys.filter((k) => k.status === 'active').length,
      grantCount: grants.length,
      credentialsByStatus: credentials,
    };
  }

  @Put(':productId/status')
  @RequireAdmin('tenants:manage')
  @RequireStepUp()
  async setStatus(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Body(new ZodValidationPipe(statusSchema)) body: z.output<typeof statusSchema>,
    @Client() client: ClientInfo,
  ) {
    const updated = await this.tenancy.setProductTenantStatus(actor.authority, productId, body.status);
    if (!updated) throw adminErrors.notFound();
    await this.auditor.record(actor, client, {
      action: 'product_tenant.status_changed',
      targetType: 'product_tenant',
      targetId: updated.product.id,
      scope: updated.scope,
      metadata: { status: body.status },
    });
    return updated.product;
  }

  // ---- customers ----------------------------------------------------------------------------

  @Get(':productId/customers')
  @RequireAdmin('tenants:read')
  async customers(@AdminCtx() actor: AdminPrincipal, @Param('productId', productParam) productId: string) {
    const { scope } = await this.product(actor, productId);
    return { customers: await this.tenancy.listCustomerTenants(scope) };
  }

  @Post(':productId/customers')
  @RequireAdmin('tenants:manage')
  async createCustomer(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Body(new ZodValidationPipe(customerSchema)) body: z.output<typeof customerSchema>,
    @Client() client: ClientInfo,
  ) {
    const { scope } = await this.product(actor, productId);
    if ((await this.tenancy.getCustomerTenant(scope, body.id)) !== undefined) {
      throw adminErrors.conflict('customer_exists', 'A customer tenant with this ID already exists in the product');
    }
    if (body.parentCustomerTenantId !== null) {
      if (body.parentCustomerTenantId === body.id) {
        throw adminErrors.validation([{ path: 'parentCustomerTenantId', message: 'must differ from the customer' }]);
      }
      if ((await this.tenancy.getCustomerTenant(scope, body.parentCustomerTenantId)) === undefined) {
        throw adminErrors.validation([{ path: 'parentCustomerTenantId', message: 'no such customer in this product' }]);
      }
    }
    const customer = await this.capacity.customer(scope, body, {
      id: actor.admin.id,
      username: actor.admin.username,
      correlationId: client.correlationId,
    });
    await this.auditor.record(actor, client, {
      action: 'customer_tenant.created',
      targetType: 'customer_tenant',
      targetId: customer.id,
      scope,
    });
    return customer;
  }

  @Put(':productId/customers/:customerId/status')
  @RequireAdmin('tenants:manage')
  async setCustomerStatus(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Param('customerId', productParam) customerId: string,
    @Body(new ZodValidationPipe(statusSchema)) body: z.output<typeof statusSchema>,
    @Client() client: ClientInfo,
  ) {
    const { scope } = await this.product(actor, productId);
    if (!(await this.tenancy.setCustomerTenantStatus(scope, customerId, body.status))) throw adminErrors.notFound();
    await this.auditor.record(actor, client, {
      action: 'customer_tenant.status_changed',
      targetType: 'customer_tenant',
      targetId: customerId,
      scope,
      metadata: { status: body.status },
    });
    return (await this.tenancy.getCustomerTenant(scope, customerId))!;
  }

  // ---- access grants ------------------------------------------------------------------------

  @Get(':productId/grants')
  @RequireAdmin('grants:read')
  async grants(@AdminCtx() actor: AdminPrincipal, @Param('productId', productParam) productId: string) {
    const { scope } = await this.product(actor, productId);
    return { grants: (await this.tenancy.listAllGrants(scope)).map(grantView) };
  }

  @Post(':productId/grants')
  @RequireAdmin('grants:manage')
  async createGrant(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Body(new ZodValidationPipe(grantSchema)) body: z.output<typeof grantSchema>,
    @Client() client: ClientInfo,
  ) {
    const { scope } = await this.product(actor, productId);
    for (const [path, id] of [
      ['granteeCustomerTenantId', body.granteeCustomerTenantId],
      ['targetCustomerTenantId', body.targetCustomerTenantId],
    ] as const) {
      if (
        id !== null &&
        id !== ALL_CUSTOMER_TENANTS &&
        (await this.tenancy.getCustomerTenant(scope, id)) === undefined
      ) {
        throw adminErrors.validation([{ path, message: 'no such customer in this product' }]);
      }
    }
    if (body.granteeCustomerTenantId === body.targetCustomerTenantId) {
      throw adminErrors.validation([
        { path: 'targetCustomerTenantId', message: 'a grant to its own data grants nothing' },
      ]);
    }
    const grant = await this.tenancy.createGrant(scope, body);
    await this.auditor.record(actor, client, {
      action: 'access_grant.created',
      targetType: 'access_grant',
      targetId: grant.id,
      scope,
      metadata: { actions: body.actions.join(',') },
    });
    return grantView(grant);
  }

  @Delete(':productId/grants/:grantId')
  @HttpCode(204)
  @RequireAdmin('grants:manage')
  async deleteGrant(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Param('grantId', new ParseUUIDPipe()) grantId: string,
    @Client() client: ClientInfo,
  ) {
    const { scope } = await this.product(actor, productId);
    if (!(await this.tenancy.deleteGrant(scope, grantId))) throw adminErrors.notFound();
    await this.auditor.record(actor, client, {
      action: 'access_grant.deleted',
      targetType: 'access_grant',
      targetId: grantId,
      scope,
    });
  }

  // ---- platform API keys --------------------------------------------------------------------

  @Get(':productId/keys')
  @RequireAdmin('keys:read')
  async keys(@AdminCtx() actor: AdminPrincipal, @Param('productId', productParam) productId: string) {
    const { scope } = await this.product(actor, productId);
    return { keys: (await this.apiKeys.list(scope)).map(keyView) };
  }

  // Returns the plaintext key once. It is never stored, logged or retrievable again.
  @Post(':productId/keys')
  @RequireAdmin('keys:manage')
  @RequireStepUp()
  async issueKey(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Body(new ZodValidationPipe(keySchema)) body: z.output<typeof keySchema>,
    @Client() client: ClientInfo,
  ) {
    const { scope } = await this.product(actor, productId);
    for (const customerId of body.allowedCustomerTenantIds ?? []) {
      if ((await this.tenancy.getCustomerTenant(scope, customerId)) === undefined) {
        throw adminErrors.validation([
          { path: 'allowedCustomerTenantIds', message: 'no such customer in this product' },
        ]);
      }
    }
    try {
      const delegated = actor.authority.kind === 'organization';
      const purpose = body.purpose ?? (delegated ? 'personal' : 'service');
      if (purpose === 'personal' && (body.expiresInDays === null || body.expiresInDays > 90))
        throw new InvalidApiKeyInputError('expiresInDays');
      if (delegated && purpose === 'service' && !body.responsibleOwner)
        throw new InvalidApiKeyInputError('responsibleOwner');
      const { plaintext, key } = await this.apiKeys.issue(scope, {
        issuance: {
          issuerId: actor.admin.id,
          purpose,
          responsibleOwner: purpose === 'personal' ? actor.admin.id : (body.responsibleOwner ?? scope.productTenantId),
        },
        name: body.name,
        scopes: body.scopes,
        expiresAt: body.expiresInDays === null ? null : new Date(Date.now() + body.expiresInDays * 86_400_000),
        allowedCustomerTenantIds: body.allowedCustomerTenantIds,
        allowedResourceTypes: body.allowedResourceTypes,
      });
      await this.auditor.record(actor, client, {
        action: 'api_key.issued',
        targetType: 'api_key',
        targetId: key.keyId,
        scope,
        metadata: { scopes: body.scopes.join(','), expires_in_days: body.expiresInDays ?? 0 },
      });
      return { key: keyView(key), plaintext };
    } catch (err: unknown) {
      if (err instanceof InvalidApiKeyInputError) throw adminErrors.validation([{ path: '', message: err.message }]);
      throw err;
    }
  }

  @Post(':productId/keys/:keyId/revoke')
  @HttpCode(200)
  @RequireAdmin('keys:manage')
  @RequireStepUp()
  async revokeKey(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Param('keyId', new ZodValidationPipe(z.string().regex(/^[0-9a-f]{24}$/))) keyId: string,
    @Client() client: ClientInfo,
  ) {
    const { scope } = await this.product(actor, productId);
    if (!(await this.apiKeys.revoke(scope, keyId))) throw adminErrors.notFound();
    await this.auditor.record(actor, client, {
      action: 'api_key.revoked',
      targetType: 'api_key',
      targetId: keyId,
      scope,
    });
    return { revoked: true };
  }

  // ---- monitoring ---------------------------------------------------------------------------

  @Get(':productId/usage')
  @RequireAdmin('monitoring:read')
  async productUsage(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Query(new ZodValidationPipe(usageQuery)) q: z.output<typeof usageQuery>,
  ) {
    const { scope } = await this.product(actor, productId);
    const result = await this.usage.operatorSummary(scope, { from: new Date(q.from), to: new Date(q.to) }, q.groupBy);
    return { from: q.from, to: q.to, groupBy: q.groupBy, ...result };
  }

  @Get(':productId/audit-events')
  @RequireAdmin('audit:read')
  async productAudit(
    @AdminCtx() actor: AdminPrincipal,
    @Param('productId', productParam) productId: string,
    @Query(new ZodValidationPipe(pageQuery)) q: z.output<typeof pageQuery>,
  ) {
    const { scope } = await this.product(actor, productId);
    const events = await this.tenantAudit.listProduct(scope, {
      ...(q.limit !== undefined && { limit: q.limit }),
      ...(q.before !== undefined && { before: new Date(q.before) }),
    });
    return {
      events: events.map((e) => ({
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
      })),
    };
  }
}
