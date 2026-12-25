import { type AccessContext, type OwnerScope } from './tenancy.types.js';

declare const tenantScopeBrand: unique symbol;

// The scope argument every tenant-owned repository operation requires. It is branded so it can
// only be produced by the two functions below, never by spreading request input into an
// object literal. Repositories filter every query by it.
export type TenantScope = OwnerScope & { readonly [tenantScopeBrand]: true };

// The normal path: derive the scope from a trusted RequestContext (or rehydrated job context).
export function tenantScopeFromContext(context: AccessContext): TenantScope {
  return Object.freeze({
    productTenantId: context.productTenantId,
    customerTenantId: context.customerTenantId,
    resourceScope: context.resourceScope === null ? null : Object.freeze({ ...context.resourceScope }),
  }) as TenantScope;
}

// Product-level scope for platform-internal lookups where the product ID comes from an
// authenticated or stored source (an API key record, the operator CLI). Never pass request
// input here.
export function trustedProductScope(productTenantId: string): TenantScope {
  return Object.freeze({ productTenantId, customerTenantId: null, resourceScope: null }) as TenantScope;
}

// Scope of a record read back from the database by platform maintenance (e.g. reconciliation of
// stuck rows). The owner columns were written from a trusted scope, so they are trusted too.
// Never pass request input here.
export function trustedStoredScope(owner: OwnerScope): TenantScope {
  return Object.freeze({
    productTenantId: owner.productTenantId,
    customerTenantId: owner.customerTenantId,
    resourceScope: owner.resourceScope === null ? null : Object.freeze({ ...owner.resourceScope }),
  }) as TenantScope;
}

export class ProductLevelScopeRequiredError extends Error {
  constructor(operation: string) {
    super(`${operation} requires a product-level scope`);
    this.name = 'ProductLevelScopeRequiredError';
  }
}

// Control-plane operations (managing customers, grants, API keys) act for the whole product.
export function assertProductLevel(scope: TenantScope, operation: string): void {
  if (scope.customerTenantId !== null || scope.resourceScope !== null) {
    throw new ProductLevelScopeRequiredError(operation);
  }
}
