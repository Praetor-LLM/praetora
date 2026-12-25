import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { type ApiErrorPayload } from '../common/http/api-error.js';
import { TENANCY_DIRECTORY, type TenancyDirectory } from './tenancy-directory.js';
import {
  type AccessContext,
  ALL_CUSTOMER_TENANTS,
  type AccessGrant,
  type OwnerScope,
  type PlatformAction,
  sameResourceScope,
} from './tenancy.types.js';

export type DenyReason = 'missing_scope' | 'cross_product' | 'cross_customer' | 'cross_resource';

export type AuthorizationDecision =
  { readonly allowed: true } | { readonly allowed: false; readonly reason: DenyReason };

const ALLOW: AuthorizationDecision = Object.freeze({ allowed: true });
const deny = (reason: DenyReason): AuthorizationDecision => ({ allowed: false, reason });

// Central policy for every platform action. Rules, in order:
// 1. The caller's API key must carry the action as a scope.
// 2. Without a target record, the action applies to the caller's own context only.
// 3. A record of another product tenant is never accessible.
// 4. Same customer tenant and same resource scope → allowed.
// 5. Anything else (parent → child, child → parent, sibling, product → customer, customer →
//    resource-scoped data) needs an explicit AccessGrant. Resource-scoped callers cannot use grants.
@Injectable()
export class AuthorizationService {
  constructor(@Inject(TENANCY_DIRECTORY) private readonly directory: TenancyDirectory) {}

  async authorize(context: AccessContext, action: PlatformAction, target?: OwnerScope): Promise<AuthorizationDecision> {
    if (!context.scopes.includes(action)) return deny('missing_scope');
    if (target === undefined) return ALLOW;
    if (target.productTenantId !== context.productTenantId) return deny('cross_product');

    const sameCustomer = target.customerTenantId === context.customerTenantId;
    if (sameCustomer && sameResourceScope(target.resourceScope, context.resourceScope)) return ALLOW;

    const failure = deny(sameCustomer ? 'cross_resource' : 'cross_customer');
    if (context.resourceScope !== null) return failure;

    const grants = await this.directory.listGrants(context.productTenantId, context.customerTenantId);
    return grants.some((g) => grantCovers(g, action, target)) ? ALLOW : failure;
  }

  // For reports across every customer of a product: a product-level caller with the scope and a
  // grant targeting all customers ('*'). Returns whether resource-scoped rows are covered too, or
  // undefined if there is no such access. Never inferred from hierarchy.
  async productWideAccess(
    context: AccessContext,
    action: PlatformAction,
  ): Promise<{ includeResources: boolean } | undefined> {
    if (!context.scopes.includes(action) || context.customerTenantId !== null || context.resourceScope !== null) {
      return undefined;
    }
    const grants = await this.directory.listGrants(context.productTenantId, null);
    const covering = grants.filter(
      (g) => g.actions.includes(action) && g.targetCustomerTenantId === ALL_CUSTOMER_TENANTS,
    );
    if (covering.length === 0) return undefined;
    return { includeResources: covering.some((g) => g.includeResourceScoped) };
  }

  // HTTP-facing helper: a missing scope is a 403; any cross-tenant denial is reported as 404 so
  // callers cannot probe for the existence of other tenants' records.
  async authorizeOrThrow(context: AccessContext, action: PlatformAction, target?: OwnerScope): Promise<void> {
    const decision = await this.authorize(context, action, target);
    if (decision.allowed) return;
    if (decision.reason === 'missing_scope') {
      const payload: ApiErrorPayload = { code: 'insufficient_scope', message: 'API key lacks a required scope' };
      throw new ForbiddenException(payload);
    }
    const payload: ApiErrorPayload = { code: 'not_found', message: 'Resource not found' };
    throw new NotFoundException(payload);
  }
}

function grantCovers(grant: AccessGrant, action: PlatformAction, target: OwnerScope): boolean {
  if (!grant.actions.includes(action)) return false;
  const customerMatches =
    grant.targetCustomerTenantId === ALL_CUSTOMER_TENANTS
      ? target.customerTenantId !== null
      : grant.targetCustomerTenantId === target.customerTenantId;
  return customerMatches && (target.resourceScope === null || grant.includeResourceScoped);
}
