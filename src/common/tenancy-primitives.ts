// Language-neutral tenancy primitives (ADR 0023): identifier formats, the action vocabulary and
// the owner-scope shape. Shared by the control plane (tenancy) and the data plane, so neither
// needs the other's modules. Keep this file free of Nest, database and service code.

// Every action the platform authorizes. API keys carry these as scopes; policies check them.
export const PLATFORM_ACTIONS = [
  'ai:invoke',
  'credentials:read',
  'credentials:manage',
  'models:read',
  'models:manage',
  'prompts:read',
  'prompts:manage',
  'usage:read',
  'billing:manage',
  'audit:read',
  'documents:read',
  'documents:write',
  'jobs:read',
  'jobs:manage',
  // Create customer tenants in the caller's product (ADR 0025). Product-level callers only.
  'customers:manage',
] as const;

export type PlatformAction = (typeof PLATFORM_ACTIONS)[number];

// A product-defined resource reference, e.g. { type: 'collection', id: 'c-42' }. Opaque to the platform.
export interface ResourceScope {
  readonly type: string;
  readonly id: string;
}

// Who owns a platform record (credential, document chunk, job, usage row, ...).
export interface OwnerScope {
  readonly productTenantId: string;
  readonly customerTenantId: string | null;
  readonly resourceScope: ResourceScope | null;
}

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
