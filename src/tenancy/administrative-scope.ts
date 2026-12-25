import { assertProductLevel, type TenantScope } from './tenant-scope.js';
import { ID_PATTERN } from './tenancy.types.js';

const brand = Symbol('administrative scope');

// Only the guard (after permission checks) and trusted installation jobs select authority.
// Omission, a plain request object or a malformed selector must never imply global access.
export const INSTALLATION_SCOPE = Object.freeze({ kind: 'installation', [brand]: true } as const);

export function organizationScope(id: string) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('Invalid organization ID');
  return Object.freeze({ kind: 'organization', id, [brand]: true } as const);
}

export type AdministrativeScope = typeof INSTALLATION_SCOPE | ReturnType<typeof organizationScope>;

export function organizationFilter(scope: AdministrativeScope): string | undefined {
  if (scope === INSTALLATION_SCOPE) return undefined;
  if (
    scope?.kind !== 'organization' ||
    scope[brand] !== true ||
    typeof scope.id !== 'string' ||
    !ID_PATTERN.test(scope.id)
  ) {
    throw new Error('Explicit administrative scope required');
  }
  return scope.id;
}

// Cross-customer reporting requires either one resolved product or explicit installation authority.
export type AdministrativeReportScope = typeof INSTALLATION_SCOPE | TenantScope;

export function reportProductId(scope: AdministrativeReportScope): string | null {
  if ('kind' in scope) {
    if (scope !== INSTALLATION_SCOPE) throw new Error('Invalid installation scope');
    return null;
  }
  assertProductLevel(scope, 'administrative report');
  if (typeof scope.productTenantId !== 'string' || !ID_PATTERN.test(scope.productTenantId))
    throw new Error('Invalid product scope');
  return scope.productTenantId;
}
