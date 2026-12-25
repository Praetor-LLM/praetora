import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, or, isNull, sql } from 'drizzle-orm';
import { DATABASE, type Database } from '../database/index.js';
import { type AdministrativeScope, INSTALLATION_SCOPE, organizationFilter } from './administrative-scope.js';
import { accessGrants, customerTenants, productTenants, organizations } from './tenancy.schema.js';
import { assertProductLevel, type TenantScope, trustedProductScope } from './tenant-scope.js';
import {
  type AccessGrant,
  type CustomerTenant,
  isPlatformAction,
  type PlatformAction,
  type ProductTenant,
  type TenantStatus,
} from './tenancy.types.js';

export interface StoredAccessGrant extends AccessGrant {
  readonly id: string;
}

export interface NewAccessGrant {
  readonly granteeCustomerTenantId: string | null;
  readonly targetCustomerTenantId: string | null;
  readonly includeResourceScoped: boolean;
  readonly actions: readonly PlatformAction[];
}

function ownedBy(authority: AdministrativeScope) {
  const organizationId = organizationFilter(authority);
  return organizationId === undefined ? undefined : eq(productTenants.organizationId, organizationId);
}

// Persistence for the tenant hierarchy and grants. Product operations require explicit authority.
// Every customer/grant operation requires a product-level TenantScope and
// filters by its product, so one product can never read, change or delete another's rows.
@Injectable()
export class TenancyRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  // --- Product tenants ---

  async createProductTenant(authority: AdministrativeScope, id: string): Promise<ProductTenant> {
    const [row] = await this.db
      .insert(productTenants)
      .values({ id, organizationId: organizationFilter(authority) ?? 'default' })
      .returning();
    return toProduct(row!);
  }

  async tryCreateProduct(authority: AdministrativeScope, id: string, limit?: number, expectedRevision?: number) {
    const organizationId = organizationFilter(authority) ?? 'default';
    return this.db.transaction(async (tx) => {
      const org = await new TenancyRepository(tx).lockOrganization(organizationId);
      if (
        org?.status !== 'active' ||
        !org.entitled ||
        (expectedRevision !== undefined && org.policyRevision !== expectedRevision)
      )
        return undefined;
      if (limit !== undefined) {
        const used = await tx.$count(productTenants, eq(productTenants.organizationId, organizationId));
        if (used >= limit) return null;
      }
      const alias = authority.kind === 'organization' ? id.toLowerCase() : null;
      const [row] = await tx
        .insert(productTenants)
        .values({ id: alias === null ? id : randomUUID(), organizationId, alias })
        .onConflictDoNothing()
        .returning();
      return row && { product: toProduct(row), scope: trustedProductScope(row.id) };
    });
  }

  async provision(provisioningKey: string) {
    const id = randomUUID();
    const [created] = await this.db
      .insert(organizations)
      .values({ id, provisioningKey, entitled: false })
      .onConflictDoNothing({ target: organizations.provisioningKey })
      .returning();
    if (created) return created;
    const [existing] = await this.db
      .select()
      .from(organizations)
      .where(eq(organizations.provisioningKey, provisioningKey));
    if (!existing) throw new Error('Provisioning retry required');
    return existing;
  }
  async organization(id: string) {
    const [row] = await this.db.select().from(organizations).where(eq(organizations.id, id));
    return row;
  }
  async eligible(ids: string[]) {
    return this.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(inArray(organizations.id, ids), eq(organizations.status, 'active'), eq(organizations.entitled, true)));
  }
  organizations() {
    return this.db.select().from(organizations).orderBy(organizations.id);
  }
  async createOrganization(id: string, createdBy: string) {
    const [row] = await this.db.insert(organizations).values({ id, createdBy }).onConflictDoNothing().returning();
    return row;
  }
  async lockOrganization(id: string) {
    const [row] = await this.db.select().from(organizations).where(eq(organizations.id, id)).for('update');
    return row;
  }
  async changePolicy(
    id: string,
    policy: Pick<
      typeof organizations.$inferSelect,
      'entitled' | 'allowedModels' | 'platformFunding' | 'dailyRequests'
    > & { retrieval?: boolean; monthlyBudgetUsd?: number | null },
  ) {
    await this.db.update(organizations).set(policy).where(eq(organizations.id, id));
  }
  async changeOrganizationStatus(id: string, status: TenantStatus) {
    await this.db.update(organizations).set({ status }).where(eq(organizations.id, id));
  }
  async organizationActive(id: string) {
    const [row] = await this.db
      .select({ status: organizations.status, entitled: organizations.entitled })
      .from(organizations)
      .where(eq(organizations.id, id));
    return row?.status === 'active' && row.entitled;
  }

  async runtimeProduct(id: string): Promise<
    | (ProductTenant & {
        organization: { id: string; revision: number };
        platformFunding: boolean;
        allowedModels: string[] | null;
      })
    | undefined
  > {
    const [row] = await this.db
      .select({
        id: productTenants.id,
        status: productTenants.status,
        retrieval: organizations.retrieval,
        held: productTenants.operatorSuspended,
        orgStatus: organizations.status,
        organizationId: organizations.id,
        revision: organizations.policyRevision,
        entitled: organizations.entitled,
        platformFunding: organizations.platformFunding,
        allowedModels: organizations.allowedModels,
      })
      .from(productTenants)
      .innerJoin(organizations, eq(organizations.id, productTenants.organizationId))
      .where(eq(productTenants.id, id));
    if (!row) return undefined;
    return {
      id: row.id,
      organization: { id: row.organizationId, revision: row.revision },
      retrieval: row.retrieval,
      platformFunding: row.platformFunding,
      allowedModels: row.allowedModels,
      status:
        row.status === 'active' && !row.held && row.orgStatus === 'active' && row.entitled ? 'active' : 'suspended',
    };
  }

  async productOwner(id: string) {
    const [row] = await this.db
      .select({ owner: productTenants.organizationId })
      .from(productTenants)
      .innerJoin(
        organizations,
        and(
          eq(organizations.id, productTenants.organizationId),
          eq(organizations.status, 'active'),
          eq(organizations.entitled, true),
        ),
      )
      .where(eq(productTenants.id, id));
    return row?.owner;
  }

  async consoleProducts(
    access: { kind: 'delegated'; organizations: string[]; products: string[] } | typeof INSTALLATION_SCOPE,
  ) {
    return this.db
      .select({ id: productTenants.id, status: productTenants.status })
      .from(productTenants)
      .where(
        access.kind === 'delegated'
          ? or(
              inArray(productTenants.organizationId, access.organizations),
              inArray(productTenants.id, access.products),
            )
          : ownedBy(access),
      )
      .orderBy(asc(productTenants.id));
  }

  async getProductTenant(authority: AdministrativeScope, id: string): Promise<ProductTenant | undefined> {
    const [row] = await this.db
      .select()
      .from(productTenants)
      .where(and(eq(productTenants.id, id), ownedBy(authority)));
    return row && toProduct(row);
  }

  async resolveProduct(authority: AdministrativeScope, id: string) {
    const product = await this.getProductTenant(authority, id);
    return product && { product, scope: trustedProductScope(product.id) };
  }

  // The scope comes from each filtered row, never from a route parameter.
  async listProductTenants(
    authority: AdministrativeScope,
  ): Promise<(ProductTenant & { scope: TenantScope; customerCount: number; createdAt: Date })[]> {
    const rows = await this.db
      .select({
        id: productTenants.id,
        alias: productTenants.alias,
        status: sql<string>`case when ${productTenants.operatorSuspended} then 'suspended' else ${productTenants.status} end`,
        createdAt: productTenants.createdAt,
        customerCount: sql<number>`(select count(*)::int from customer_tenants c where c.product_tenant_id = product_tenants.id)`,
      })
      .from(productTenants)
      .where(ownedBy(authority))
      .orderBy(asc(productTenants.id));
    return rows.map((r) => ({
      id: r.id,
      ...(r.alias && { alias: r.alias }),
      status: r.status as TenantStatus,
      scope: trustedProductScope(r.id),
      customerCount: r.customerCount,
      createdAt: r.createdAt,
    }));
  }

  async setProductTenantStatus(authority: AdministrativeScope, id: string, status: TenantStatus) {
    const rows = await this.db
      .update(productTenants)
      .set({
        status,
        ...(authority === INSTALLATION_SCOPE && { operatorSuspended: status === 'suspended' }),
        updatedAt: sql`now()`,
      })
      .where(and(eq(productTenants.id, id), ownedBy(authority)))
      .returning();
    const row = rows[0];
    return row && { product: toProduct(row), scope: trustedProductScope(row.id) };
  }

  // --- Customer tenants (product-scoped) ---

  // Customer capacity is per product. The same organization lock serializes
  // allocation with policy changes, including when multiple API replicas race.
  async tryCreateCustomer(
    scope: TenantScope,
    input: { readonly id: string; readonly parentCustomerTenantId: string | null },
    policy: { organizationId: string; revision: number; maximum: number },
  ) {
    assertProductLevel(scope, 'tryCreateCustomer');
    return this.db.transaction(async (tx) => {
      const repo = new TenancyRepository(tx);
      const org = await repo.lockOrganization(policy.organizationId);
      if (org?.policyRevision !== policy.revision || org.status !== 'active' || !org.entitled) return undefined;
      const product = await repo.runtimeProduct(scope.productTenantId);
      if (product?.status !== 'active' || product.organization.id !== org.id) return undefined;
      const used = await tx.$count(customerTenants, eq(customerTenants.productTenantId, scope.productTenantId));
      if (used >= policy.maximum) return null;
      return repo.createCustomerTenant(scope, input);
    });
  }

  async createCustomerTenant(
    scope: TenantScope,
    input: { readonly id: string; readonly parentCustomerTenantId: string | null },
  ): Promise<CustomerTenant> {
    assertProductLevel(scope, 'createCustomerTenant');
    const [row] = await this.db
      .insert(customerTenants)
      .values({
        productTenantId: scope.productTenantId,
        id: input.id,
        parentCustomerTenantId: input.parentCustomerTenantId,
      })
      .returning();
    return toCustomer(row!);
  }

  async getCustomerTenant(scope: TenantScope, id: string): Promise<CustomerTenant | undefined> {
    const [row] = await this.db
      .select()
      .from(customerTenants)
      .where(and(eq(customerTenants.productTenantId, scope.productTenantId), eq(customerTenants.id, id)));
    return row && toCustomer(row);
  }

  async listCustomerTenants(scope: TenantScope): Promise<CustomerTenant[]> {
    assertProductLevel(scope, 'listCustomerTenants');
    const rows = await this.db
      .select()
      .from(customerTenants)
      .where(eq(customerTenants.productTenantId, scope.productTenantId))
      .orderBy(asc(customerTenants.id));
    return rows.map(toCustomer);
  }

  async setCustomerTenantStatus(scope: TenantScope, id: string, status: TenantStatus): Promise<boolean> {
    assertProductLevel(scope, 'setCustomerTenantStatus');
    const rows = await this.db
      .update(customerTenants)
      .set({ status, updatedAt: sql`now()` })
      .where(and(eq(customerTenants.productTenantId, scope.productTenantId), eq(customerTenants.id, id)))
      .returning({ id: customerTenants.id });
    return rows.length > 0;
  }

  // Hard delete. Fails while child customers exist (FK restrict); cascades the customer's grants.
  async deleteCustomerTenant(scope: TenantScope, id: string): Promise<boolean> {
    assertProductLevel(scope, 'deleteCustomerTenant');
    const rows = await this.db
      .delete(customerTenants)
      .where(and(eq(customerTenants.productTenantId, scope.productTenantId), eq(customerTenants.id, id)))
      .returning({ id: customerTenants.id });
    return rows.length > 0;
  }

  // --- Access grants (product-scoped) ---

  async createGrant(scope: TenantScope, grant: NewAccessGrant): Promise<StoredAccessGrant> {
    assertProductLevel(scope, 'createGrant');
    const [row] = await this.db
      .insert(accessGrants)
      .values({
        productTenantId: scope.productTenantId,
        granteeCustomerTenantId: grant.granteeCustomerTenantId,
        targetCustomerTenantId: grant.targetCustomerTenantId,
        includeResourceScoped: grant.includeResourceScoped,
        actions: [...grant.actions],
      })
      .returning();
    return toGrant(row!);
  }

  async listGrants(scope: TenantScope, granteeCustomerTenantId: string | null): Promise<StoredAccessGrant[]> {
    const rows = await this.db
      .select()
      .from(accessGrants)
      .where(
        and(
          eq(accessGrants.productTenantId, scope.productTenantId),
          granteeCustomerTenantId === null
            ? isNull(accessGrants.granteeCustomerTenantId)
            : eq(accessGrants.granteeCustomerTenantId, granteeCustomerTenantId),
        ),
      )
      .orderBy(asc(accessGrants.createdAt));
    return rows.map(toGrant);
  }

  // Every grant of the product, whoever holds it (platform administration).
  async listAllGrants(scope: TenantScope): Promise<StoredAccessGrant[]> {
    assertProductLevel(scope, 'listAllGrants');
    const rows = await this.db
      .select()
      .from(accessGrants)
      .where(eq(accessGrants.productTenantId, scope.productTenantId))
      .orderBy(asc(accessGrants.createdAt));
    return rows.map(toGrant);
  }

  async deleteGrant(scope: TenantScope, id: string): Promise<boolean> {
    assertProductLevel(scope, 'deleteGrant');
    if (!UUID.test(id)) return false;
    const rows = await this.db
      .delete(accessGrants)
      .where(and(eq(accessGrants.productTenantId, scope.productTenantId), eq(accessGrants.id, id)))
      .returning({ id: accessGrants.id });
    return rows.length > 0;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toProduct(row: typeof productTenants.$inferSelect): ProductTenant {
  return {
    id: row.id,
    ...(row.alias && { alias: row.alias }),
    status: row.operatorSuspended ? 'suspended' : (row.status as TenantStatus),
  };
}

function toCustomer(row: typeof customerTenants.$inferSelect): CustomerTenant {
  return {
    id: row.id,
    productTenantId: row.productTenantId,
    parentCustomerTenantId: row.parentCustomerTenantId,
    status: row.status as TenantStatus,
  };
}

function toGrant(row: typeof accessGrants.$inferSelect): StoredAccessGrant {
  return {
    id: row.id,
    productTenantId: row.productTenantId,
    granteeCustomerTenantId: row.granteeCustomerTenantId,
    targetCustomerTenantId: row.targetCustomerTenantId,
    includeResourceScoped: row.includeResourceScoped,
    // Unknown actions (e.g. removed in a later release) are dropped rather than trusted.
    actions: row.actions.filter(isPlatformAction),
  };
}
