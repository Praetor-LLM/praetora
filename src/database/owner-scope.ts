import { and, eq, isNull, type SQL, sql } from 'drizzle-orm';
import { check, type PgColumn, text } from 'drizzle-orm/pg-core';

// Every tenant-owned table carries these four columns (docs/persistence.md). They mirror
// OwnerScope: product tenant (required), customer tenant (null = product-level data) and an
// optional resource scope whose type and id are both set or both null.
export function ownerScopeColumns() {
  return {
    productTenantId: text('product_tenant_id').notNull(),
    customerTenantId: text('customer_tenant_id'),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
  };
}

export interface OwnerScopeColumns {
  readonly productTenantId: PgColumn;
  readonly customerTenantId: PgColumn;
  readonly resourceType: PgColumn;
  readonly resourceId: PgColumn;
}

export function resourceScopeCompleteCheck(name: string, table: OwnerScopeColumns) {
  return check(name, sql`(${table.resourceType} is null) = (${table.resourceId} is null)`);
}

// Structural copy of the tenancy OwnerScope, so this module does not depend on tenancy.
export interface ScopeValues {
  readonly productTenantId: string;
  readonly customerTenantId: string | null;
  readonly resourceScope: { readonly type: string; readonly id: string } | null;
}

// Exact-match filter for tenant-owned rows. NULL customer/resource values match only NULL,
// never "any", so a narrower or broader scope never sees these rows.
export function ownerScopeWhere(table: OwnerScopeColumns, scope: ScopeValues): SQL {
  return and(
    eq(table.productTenantId, scope.productTenantId),
    scope.customerTenantId === null
      ? isNull(table.customerTenantId)
      : eq(table.customerTenantId, scope.customerTenantId),
    scope.resourceScope === null
      ? and(isNull(table.resourceType), isNull(table.resourceId))
      : and(eq(table.resourceType, scope.resourceScope.type), eq(table.resourceId, scope.resourceScope.id)),
  )!;
}
