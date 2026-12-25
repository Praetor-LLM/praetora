import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { DATABASE, type Database, ownerScopeWhere } from '../database/index.js';
import { type TenantScope } from '../tenancy/index.js';
import { type Payer } from './usage-ledger.repository.js';
import { billingPolicies } from './usage.schema.js';

export interface BillingPolicy {
  readonly byokPayer: Payer | null;
  readonly platformManagedPayer: Payer | null;
}

// Tenant-scoped persistence for billing policies (who pays per credential mode).
@Injectable()
export class BillingPolicyRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async get(scope: TenantScope): Promise<(BillingPolicy & { updatedAt: Date }) | undefined> {
    const [row] = await this.db.select().from(billingPolicies).where(ownerScopeWhere(billingPolicies, scope));
    return (
      row && {
        byokPayer: row.byokPayer as Payer | null,
        platformManagedPayer: row.platformManagedPayer as Payer | null,
        updatedAt: row.updatedAt,
      }
    );
  }

  // Product- and customer-level billing policies of a product, for the policy snapshot compiler.
  async listForProduct(productTenantId: string): Promise<{ customerTenantId: string | null; policy: BillingPolicy }[]> {
    const rows = await this.db
      .select()
      .from(billingPolicies)
      .where(eq(billingPolicies.productTenantId, productTenantId));
    return rows.map((row) => ({
      customerTenantId: row.customerTenantId,
      policy: {
        byokPayer: row.byokPayer as Payer | null,
        platformManagedPayer: row.platformManagedPayer as Payer | null,
      },
    }));
  }

  async put(scope: TenantScope, policy: BillingPolicy): Promise<void> {
    const values = { byokPayer: policy.byokPayer, platformManagedPayer: policy.platformManagedPayer };
    const updated = await this.db
      .update(billingPolicies)
      .set({ ...values, updatedAt: sql`now()` })
      .where(ownerScopeWhere(billingPolicies, scope))
      .returning({ id: billingPolicies.id });
    if (updated.length > 0) return;
    const inserted = await this.db
      .insert(billingPolicies)
      .values({
        productTenantId: scope.productTenantId,
        customerTenantId: scope.customerTenantId,
        resourceType: null,
        resourceId: null,
        ...values,
      })
      .onConflictDoNothing()
      .returning({ id: billingPolicies.id });
    if (inserted.length === 0) {
      await this.db
        .update(billingPolicies)
        .set({ ...values, updatedAt: sql`now()` })
        .where(ownerScopeWhere(billingPolicies, scope));
    }
  }
}
