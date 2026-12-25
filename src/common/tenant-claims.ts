import { type IncomingHttpHeaders } from 'node:http';
import { type ApiErrorDetail } from './http/api-error.js';
import { ID_PATTERN, RESOURCE_TYPE_PATTERN, type ResourceScope } from './tenancy-primitives.js';

// Optional tenant claims a product sends per request. They are validated against stored
// relationships and the key's allowances before use; on their own they prove nothing.
export const TENANT_HEADERS = {
  customerTenantId: 'x-customer-tenant-id',
  resourceType: 'x-resource-type',
  resourceId: 'x-resource-id',
  actorId: 'x-actor-id',
} as const;

export interface TenantClaims {
  readonly customerTenantId: string | null;
  readonly resourceScope: ResourceScope | null;
  readonly actorId: string | null;
}

export class TenantClaimsFormatError extends Error {
  constructor(readonly details: readonly ApiErrorDetail[]) {
    super('Invalid tenant context headers');
    this.name = 'TenantClaimsFormatError';
  }
}

function single(headers: IncomingHttpHeaders, name: string, details: ApiErrorDetail[]): string | null {
  const value = headers[name];
  if (value === undefined) return null;
  if (Array.isArray(value)) {
    details.push({ path: name, message: 'must be sent once' });
    return null;
  }
  return value;
}

// Header names are reported on failure; header values never are.
export function parseTenantClaims(headers: IncomingHttpHeaders): TenantClaims {
  const details: ApiErrorDetail[] = [];
  const check = (name: string, pattern: RegExp, message: string): string | null => {
    const value = single(headers, name, details);
    if (value !== null && !pattern.test(value)) {
      details.push({ path: name, message });
      return null;
    }
    return value;
  };

  const idMessage = 'must be 1-128 characters: letters, digits, ".", "_", ":" or "-"';
  const customerTenantId = check(TENANT_HEADERS.customerTenantId, ID_PATTERN, idMessage);
  const resourceType = check(
    TENANT_HEADERS.resourceType,
    RESOURCE_TYPE_PATTERN,
    'must be 1-64 lowercase characters starting with a letter',
  );
  const resourceId = check(TENANT_HEADERS.resourceId, ID_PATTERN, idMessage);
  const actorId = check(TENANT_HEADERS.actorId, ID_PATTERN, idMessage);

  const typeSent = headers[TENANT_HEADERS.resourceType] !== undefined;
  const idSent = headers[TENANT_HEADERS.resourceId] !== undefined;
  if (typeSent !== idSent) {
    details.push({
      path: typeSent ? TENANT_HEADERS.resourceId : TENANT_HEADERS.resourceType,
      message: `${TENANT_HEADERS.resourceType} and ${TENANT_HEADERS.resourceId} must be sent together`,
    });
  }

  if (details.length > 0) throw new TenantClaimsFormatError(details);
  return {
    customerTenantId,
    resourceScope: resourceType !== null && resourceId !== null ? { type: resourceType, id: resourceId } : null,
    actorId,
  };
}
