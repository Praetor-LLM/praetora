import { type ContextResponse, type PlatformAction } from '../api/types';

// The platform has no user roles: a platform API key carries scopes and a tenant context
// (docs/tenancy-and-authorization.md). The console names the common scope bundles as roles so
// people can recognise what a key is for. This is presentation only; the API enforces scopes.

export type RoleId = 'product-admin' | 'customer-admin' | 'developer' | 'finance-audit' | 'read-only' | 'custom';

export interface RoleInfo {
  readonly id: RoleId;
  readonly label: string;
  readonly summary: string;
}

export const ROLE_INFO: Record<RoleId, RoleInfo> = {
  'product-admin': {
    id: 'product-admin',
    label: 'Product admin',
    summary: 'Manages product credentials, model policies, prompts and quotas. Can review audit events.',
  },
  'customer-admin': {
    id: 'customer-admin',
    label: 'Customer admin',
    summary: 'Manages one customer tenant inside a product.',
  },
  developer: {
    id: 'developer',
    label: 'Developer',
    summary: 'Builds AI features: invokes capabilities, authors prompts, ingests documents.',
  },
  'finance-audit': {
    id: 'finance-audit',
    label: 'Finance & audit',
    summary: 'Reads usage and the audit trail and sets quotas.',
  },
  'read-only': { id: 'read-only', label: 'Read-only', summary: 'Can view but not change anything.' },
  custom: { id: 'custom', label: 'Custom key', summary: 'A custom combination of scopes.' },
};

// Scope bundles for issuing keys (operator console) and for recognising roles.
export const ROLE_PRESETS: Record<Exclude<RoleId, 'custom' | 'customer-admin'>, readonly PlatformAction[]> = {
  'product-admin': [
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
    'customers:manage',
  ],
  developer: [
    'ai:invoke',
    'models:read',
    'prompts:read',
    'prompts:manage',
    'documents:read',
    'documents:write',
    'jobs:read',
  ],
  'finance-audit': ['usage:read', 'billing:manage', 'audit:read', 'credentials:read', 'models:read'],
  'read-only': [
    'credentials:read',
    'models:read',
    'prompts:read',
    'usage:read',
    'audit:read',
    'documents:read',
    'jobs:read',
  ],
};

const MANAGE: readonly PlatformAction[] = ['credentials:manage', 'models:manage', 'prompts:manage'];

export function deriveRole(ctx: Pick<ContextResponse, 'scopes' | 'customerTenantId'>): RoleInfo {
  const s = new Set(ctx.scopes);
  const has = (list: readonly PlatformAction[]) => list.every((a) => s.has(a));
  if (MANAGE.every((a) => s.has(a))) {
    return ctx.customerTenantId === null ? ROLE_INFO['product-admin'] : ROLE_INFO['customer-admin'];
  }
  if (has(['ai:invoke', 'prompts:manage']) || has(['ai:invoke', 'documents:write'])) return ROLE_INFO.developer;
  if (has(['usage:read', 'audit:read', 'billing:manage'])) return ROLE_INFO['finance-audit'];
  if (ctx.scopes.length > 0 && ctx.scopes.every((a) => a.endsWith(':read'))) return ROLE_INFO['read-only'];
  return ROLE_INFO.custom;
}

export function can(scopes: readonly PlatformAction[] | undefined, ...needed: PlatformAction[]): boolean {
  return scopes !== undefined && needed.every((a) => scopes.includes(a));
}

export const SCOPE_DESCRIPTIONS: Record<PlatformAction, string> = {
  'ai:invoke': 'Invoke AI capabilities (POST /v1/ai/invoke and /v1/ai/stream)',
  'credentials:read': 'View provider credentials (never the keys)',
  'credentials:manage': 'Add, rotate, disable and delete provider credentials',
  'models:read': 'View the model catalog and model policy',
  'models:manage': 'Change the model policy',
  'prompts:read': 'View prompt templates',
  'prompts:manage': 'Create, activate and retire prompt versions',
  'usage:read': 'View usage reports, the request ledger and quotas',
  'billing:manage': 'Set quotas. Changing who pays also requires installation console management.',
  'audit:read': 'View the tenant-scoped audit trail',
  'documents:read': 'Search and read retrieval documents',
  'documents:write': 'Ingest and delete retrieval documents',
  'jobs:read': 'View background jobs',
  'jobs:manage': 'Cancel background jobs',
  'customers:manage': 'Create customer tenants in this product (product-level keys only)',
};
