// Generic tenant hierarchy (ADR 0003): product tenant → optional customer tenant → resource scope.
// Names are deliberately product-agnostic; the platform does not know what a product calls them.

import {
  ID_PATTERN,
  type OwnerScope,
  PLATFORM_ACTIONS,
  type PlatformAction,
  RESOURCE_TYPE_PATTERN,
  type ResourceScope,
} from '../common/tenancy-primitives.js';

// Language-neutral primitives live in common/tenancy-primitives (shared with the data plane).
export {
  ID_PATTERN,
  type OwnerScope,
  PLATFORM_ACTIONS,
  type PlatformAction,
  RESOURCE_TYPE_PATTERN,
  type ResourceScope,
};

export function isPlatformAction(value: string): value is PlatformAction {
  return (PLATFORM_ACTIONS as readonly string[]).includes(value);
}

export type TenantStatus = 'active' | 'suspended';

export interface ProductTenant {
  readonly retrieval?: boolean;
  readonly alias?: string;
  readonly id: string;
  readonly status: TenantStatus;
}

export interface CustomerTenant {
  readonly id: string;
  readonly productTenantId: string;
  // Optional generic hierarchy among customers. Grants nothing by itself.
  readonly parentCustomerTenantId: string | null;
  readonly status: TenantStatus;
}

// The trusted scope a caller acts in. Always derived from authentication, never from input.
export interface AccessContext {
  readonly productTenantId: string;
  readonly customerTenantId: string | null;
  readonly resourceScope: ResourceScope | null;
  readonly scopes: readonly PlatformAction[];
}

// An explicit policy that lets callers at one level act on data owned by another level of the
// same product. Without a matching grant, access requires an exact scope match.
export interface AccessGrant {
  readonly productTenantId: string;
  // Callers this grant applies to: a specific customer tenant, or product-level callers (null).
  readonly granteeCustomerTenantId: string | null;
  // Data it covers: one customer tenant, every customer tenant of the product
  // (ALL_CUSTOMER_TENANTS, which never matches product-level data), or product-level data (null).
  readonly targetCustomerTenantId: string | null;
  // Whether resource-scoped records under the target are included.
  readonly includeResourceScoped: boolean;
  readonly actions: readonly PlatformAction[];
}

// Wildcard grant target. Cannot collide with a real ID: ID_PATTERN forbids a leading '*'.
export const ALL_CUSTOMER_TENANTS = '*';

export function sameResourceScope(a: ResourceScope | null, b: ResourceScope | null): boolean {
  return a === null || b === null ? a === b : a.type === b.type && a.id === b.id;
}
