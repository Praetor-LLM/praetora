import { Injectable } from '@nestjs/common';
import { type TenancyDirectory } from './tenancy-directory.js';
import { TenancyRepository } from './tenancy.repository.js';
import { trustedProductScope } from './tenant-scope.js';
import { type AccessGrant, type CustomerTenant, type ProductTenant } from './tenancy.types.js';

// TenancyDirectory backed by PostgreSQL. The product ID always comes from an authenticated API
// key record (TenantContextResolver), so building a trusted product scope here is safe.
@Injectable()
export class PostgresTenancyDirectory implements TenancyDirectory {
  constructor(private readonly repository: TenancyRepository) {}

  async getProductTenant(productTenantId: string): Promise<ProductTenant | undefined> {
    const product = await this.repository.runtimeProduct(productTenantId);
    return (
      product && { id: product.id, status: product.status, ...(product.retrieval === false && { retrieval: false }) }
    );
  }

  getCustomerTenant(productTenantId: string, customerTenantId: string): Promise<CustomerTenant | undefined> {
    return this.repository.getCustomerTenant(trustedProductScope(productTenantId), customerTenantId);
  }

  listGrants(productTenantId: string, granteeCustomerTenantId: string | null): Promise<readonly AccessGrant[]> {
    return this.repository.listGrants(trustedProductScope(productTenantId), granteeCustomerTenantId);
  }
}
