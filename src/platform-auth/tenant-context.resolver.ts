import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { type PlatformAction, TENANCY_DIRECTORY, type TenancyDirectory } from '../tenancy/index.js';
import { type StoredApiKey } from './api-key-store.js';
import { type RequestContext, type RequestPrincipal } from './request-context.js';
import { type TenantClaims } from '../common/tenant-claims.js';

export type ContextRejectionReason =
  | 'product_inactive'
  | 'customer_not_found'
  | 'customer_inactive'
  | 'customer_not_allowed'
  | 'resource_type_not_allowed'
  | 'credential_unusable'
  | 'product_mismatch'
  | 'malformed_reference';

// Internal reason is for logs and tests; callers receive one generic message so they cannot
// probe which tenants exist.
export class TenantContextRejectedError extends Error {
  constructor(readonly reason: ContextRejectionReason) {
    super(`Tenant context rejected: ${reason}`);
    this.name = 'TenantContextRejectedError';
  }
}

// Turns an authenticated key plus unverified tenant claims into a trusted RequestContext.
// Used for HTTP requests and, via TrustedContextRehydrator, for job execution.
@Injectable()
export class TenantContextResolver {
  constructor(
    @Inject(TENANCY_DIRECTORY) private readonly directory: TenancyDirectory,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async resolve(
    key: StoredApiKey,
    claims: TenantClaims,
    correlationId: string,
    scopes: readonly PlatformAction[] = key.scopes,
    principal: RequestPrincipal = { kind: 'product_api_key', apiKeyId: key.keyId },
  ): Promise<RequestContext> {
    // The product tenant comes from the stored key, never from the request.
    const product = await this.directory.getProductTenant(key.productTenantId);
    if (product?.status !== 'active') throw new TenantContextRejectedError('product_inactive');

    // Key allowances are an upper bound on the context, not a filter on claims that happen to be
    // present: a restricted key that omits a claim header must not fall back to the broader
    // product-level or customer-level context.
    if (claims.customerTenantId === null) {
      if (key.allowedCustomerTenantIds !== null) throw new TenantContextRejectedError('customer_not_allowed');
    } else {
      // Scoped by the key's product: another product's customer is simply "not found".
      const customer = await this.directory.getCustomerTenant(product.id, claims.customerTenantId);
      if (customer === undefined) throw new TenantContextRejectedError('customer_not_found');
      if (customer.status !== 'active') throw new TenantContextRejectedError('customer_inactive');
      if (key.allowedCustomerTenantIds !== null && !key.allowedCustomerTenantIds.includes(customer.id)) {
        throw new TenantContextRejectedError('customer_not_allowed');
      }
    }

    if (
      key.allowedResourceTypes !== null &&
      (claims.resourceScope === null || !key.allowedResourceTypes.includes(claims.resourceScope.type))
    ) {
      throw new TenantContextRejectedError('resource_type_not_allowed');
    }

    return Object.freeze({
      productTenantId: product.id,
      customerTenantId: claims.customerTenantId,
      resourceScope: claims.resourceScope === null ? null : Object.freeze({ ...claims.resourceScope }),
      scopes: Object.freeze(
        product.retrieval === false ? scopes.filter((scope) => !scope.startsWith('documents:')) : [...scopes],
      ),
      correlationId,
      environment: this.config.platformEnvironment,
      principal: Object.freeze({ ...principal }),
      actorId: claims.actorId,
    });
  }
}
