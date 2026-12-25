import { Injectable } from '@nestjs/common';
import { type AccessGrant, type CustomerTenant, type ProductTenant } from './tenancy.types.js';

// Read port for tenant relationships. Every lookup below the product level is keyed by the
// product tenant, so a customer of another product is indistinguishable from a missing one.
export interface TenancyDirectory {
  getProductTenant(productTenantId: string): Promise<ProductTenant | undefined>;
  getCustomerTenant(productTenantId: string, customerTenantId: string): Promise<CustomerTenant | undefined>;
  listGrants(productTenantId: string, granteeCustomerTenantId: string | null): Promise<readonly AccessGrant[]>;
}

export const TENANCY_DIRECTORY = Symbol('TENANCY_DIRECTORY');

export interface TenancySnapshot {
  readonly productTenants: readonly ProductTenant[];
  readonly customerTenants: readonly CustomerTenant[];
  readonly grants: readonly AccessGrant[];
}

// In-memory fake for unit tests. The application binds PostgresTenancyDirectory.
@Injectable()
export class InMemoryTenancyDirectory implements TenancyDirectory {
  private snapshot: TenancySnapshot = { productTenants: [], customerTenants: [], grants: [] };

  replace(snapshot: TenancySnapshot): void {
    this.snapshot = snapshot;
  }

  getProductTenant(productTenantId: string): Promise<ProductTenant | undefined> {
    return Promise.resolve(this.snapshot.productTenants.find((p) => p.id === productTenantId));
  }

  getCustomerTenant(productTenantId: string, customerTenantId: string): Promise<CustomerTenant | undefined> {
    return Promise.resolve(
      this.snapshot.customerTenants.find((c) => c.productTenantId === productTenantId && c.id === customerTenantId),
    );
  }

  listGrants(productTenantId: string, granteeCustomerTenantId: string | null): Promise<readonly AccessGrant[]> {
    return Promise.resolve(
      this.snapshot.grants.filter(
        (g) => g.productTenantId === productTenantId && g.granteeCustomerTenantId === granteeCustomerTenantId,
      ),
    );
  }
}
