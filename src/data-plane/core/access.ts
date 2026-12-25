import { bearerToken, parseApiKey, secretMatches } from '../../common/api-key-format.js';
import { type TenantClaims } from '../../common/tenant-claims.js';
import { type ApiKeySnapshot, type ScopeSnapshot } from '../contracts/policy-snapshot.js';
import { type PolicySnapshotReader, SnapshotUnavailableError } from './ports.js';

// Authentication and tenant-context resolution for the data plane, applied to compiled
// snapshots only (ADR 0023). Same rules as the control plane's PlatformAuthGuard and
// TenantContextResolver; the contract suite checks both give the same answers.

// The trusted context of one data-plane request. Built only here, from the key's snapshot and
// validated claims; immutable afterwards.
export interface DataPlaneContext {
  readonly productTenantId: string;
  readonly customerTenantId: string | null;
  readonly resourceScope: { readonly type: string; readonly id: string } | null;
  readonly scopes: readonly string[];
  readonly correlationId: string;
  readonly environment: string;
  // The authenticating platform API key, or null for in-process control-plane callers.
  readonly apiKeyId: string | null;
  // Asserted by the product for attribution only; never used for authorization.
  readonly actorId: string | null;
}

export type TenantRejectionReason =
  | 'product_inactive'
  | 'customer_not_found'
  | 'customer_inactive'
  | 'customer_not_allowed'
  | 'resource_type_not_allowed';

export class AccessDeniedError extends Error {
  constructor(
    readonly kind: 'unauthenticated' | 'tenant_context_denied' | 'insufficient_scope',
    // Internal reason for logs and tests; callers get one generic message per kind.
    readonly reason?: TenantRejectionReason,
  ) {
    super(`Access denied: ${kind}${reason === undefined ? '' : ` (${reason})`}`);
    this.name = 'AccessDeniedError';
  }
}

const UNKNOWN_KEY_HASH = '0'.repeat(64);

// Returns the key's snapshot, or throws AccessDeniedError('unauthenticated') for every failure
// (missing, malformed, other environment, unknown, wrong secret, revoked, expired) alike.
export async function authenticate(
  reader: PolicySnapshotReader,
  authorization: string | string[] | undefined,
  environment: string,
  now: Date = new Date(),
): Promise<ApiKeySnapshot> {
  const token = bearerToken(authorization);
  const parsed = token === undefined ? undefined : parseApiKey(token);
  if (parsed === undefined || parsed.environment !== environment) throw new AccessDeniedError('unauthenticated');
  const key = await reader.apiKey(parsed.keyId);
  // The hash comparison runs for unknown keys too, so timing does not reveal valid key IDs.
  const matches = secretMatches(parsed.secret, key?.secretHash ?? UNKNOWN_KEY_HASH);
  if (key === undefined || !matches || !isUsable(key, now)) throw new AccessDeniedError('unauthenticated');
  return key;
}

export function isUsable(key: ApiKeySnapshot, now: Date): boolean {
  return key.status === 'active' && (key.expiresAt === null || Date.parse(key.expiresAt) > now.getTime());
}

// Validates the product's tenant claims against the key's allowances and the compiled scopes.
// Key allowances bound the context: a restricted key that omits a claim does not fall back to a
// broader product- or customer-level context.
export async function resolveAccess(
  reader: PolicySnapshotReader,
  key: ApiKeySnapshot,
  claims: TenantClaims,
  correlationId: string,
  environment: string,
  requiredScope: string,
): Promise<{ context: DataPlaneContext; scope: ScopeSnapshot }> {
  if (!key.productActive) throw new AccessDeniedError('tenant_context_denied', 'product_inactive');

  let scope: ScopeSnapshot | undefined;
  if (claims.customerTenantId === null) {
    if (key.allowedCustomerTenantIds !== null) {
      throw new AccessDeniedError('tenant_context_denied', 'customer_not_allowed');
    }
    scope = await reader.scope(key.productTenantId, null);
    // The key exists, so the product does: a missing product scope is a compile lag.
    if (scope === undefined) throw new SnapshotUnavailableError();
    if (!scope.active) throw new AccessDeniedError('tenant_context_denied', 'product_inactive');
  } else {
    // Looked up under the key's product: another product's customer is simply "not found".
    scope = await reader.scope(key.productTenantId, claims.customerTenantId);
    if (scope === undefined) throw new AccessDeniedError('tenant_context_denied', 'customer_not_found');
    if (!scope.active) throw new AccessDeniedError('tenant_context_denied', 'customer_inactive');
    if (key.allowedCustomerTenantIds !== null && !key.allowedCustomerTenantIds.includes(claims.customerTenantId)) {
      throw new AccessDeniedError('tenant_context_denied', 'customer_not_allowed');
    }
  }

  if (
    key.allowedResourceTypes !== null &&
    (claims.resourceScope === null || !key.allowedResourceTypes.includes(claims.resourceScope.type))
  ) {
    throw new AccessDeniedError('tenant_context_denied', 'resource_type_not_allowed');
  }
  if (
    scope.productTenantId !== key.productTenantId ||
    scope.customerTenantId !== claims.customerTenantId ||
    scope.organization.id !== key.organization.id ||
    scope.organization.revision !== key.organization.revision
  )
    throw new SnapshotUnavailableError();
  if (!key.scopes.includes(requiredScope)) throw new AccessDeniedError('insufficient_scope');

  const context: DataPlaneContext = Object.freeze({
    productTenantId: key.productTenantId,
    customerTenantId: claims.customerTenantId,
    resourceScope: claims.resourceScope === null ? null : Object.freeze({ ...claims.resourceScope }),
    scopes: Object.freeze([...key.scopes]),
    correlationId,
    environment,
    apiKeyId: key.keyId,
    actorId: claims.actorId,
  });
  return { context, scope };
}
