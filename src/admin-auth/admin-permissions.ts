// Platform administrator permissions (ADR 0020). A separate vocabulary from product API key
// scopes (PlatformAction): administrators manage the platform itself and never act as a tenant.
export const ADMIN_PERMISSIONS = [
  'admins:read',
  'admins:manage',
  'tenants:read',
  'tenants:manage',
  'keys:read',
  'keys:manage',
  'grants:read',
  'grants:manage',
  'operations:run',
  'monitoring:read',
  'audit:read',
  // Product consoles (ADR 0021): open every product's console read-only, or with full access.
  // Per-product access for other users is granted separately (admin_product_access).
  'consoles:read',
  'consoles:manage',
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

// member: no platform permissions; works only in the product consoles they are given access to.
export const ADMIN_ROLES = ['owner', 'admin', 'operator', 'viewer', 'member', 'custom'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

// Fixed bundles. "custom" takes an explicit permission list.
export const ROLE_PERMISSIONS: Readonly<Record<Exclude<AdminRole, 'custom'>, readonly AdminPermission[]>> = {
  owner: ADMIN_PERMISSIONS,
  admin: ADMIN_PERMISSIONS.filter((p) => p !== 'admins:manage'),
  operator: [
    'tenants:read',
    'tenants:manage',
    'keys:read',
    'keys:manage',
    'grants:read',
    'grants:manage',
    'operations:run',
    'monitoring:read',
    'consoles:read',
  ],
  viewer: ['admins:read', 'tenants:read', 'keys:read', 'grants:read', 'monitoring:read', 'audit:read', 'consoles:read'],
  member: [],
};

export function isAdminPermission(value: string): value is AdminPermission {
  return (ADMIN_PERMISSIONS as readonly string[]).includes(value);
}

export function permissionsFor(role: AdminRole, custom: readonly AdminPermission[] = []): AdminPermission[] {
  const list = role === 'custom' ? custom : ROLE_PERMISSIONS[role];
  // Canonical order, no duplicates.
  return ADMIN_PERMISSIONS.filter((p) => list.includes(p));
}

export function hasAll(held: readonly string[], needed: readonly string[]): boolean {
  return needed.every((p) => held.includes(p));
}
