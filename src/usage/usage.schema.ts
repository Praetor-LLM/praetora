import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { ownerScopeColumns, resourceScopeCompleteCheck } from '../database/owner-scope.js';
// The append-only usage ledger (ai_requests, ai_attempts) is owned by the data plane, which writes
// it; billing and reports only read it (ADR 0023).
export { aiAttempts, aiRequests, attemptTotalTokens } from '../data-plane/data-plane.schema.js';
// Schema files may reference other modules' schema files for foreign keys only.
import { customerTenants, productTenants } from '../tenancy/tenancy.schema.js';

// Who pays for usage, per credential mode (ADR 0006). Product (customer NULL) or customer level;
// NULL fields inherit customer → product → platform default.
export const billingPolicies = pgTable(
  'billing_policies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    byokPayer: text('byok_payer'),
    platformManagedPayer: text('platform_managed_payer'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'billing_policies_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'billing_policies_customer_fk',
      columns: [t.productTenantId, t.customerTenantId],
      foreignColumns: [customerTenants.productTenantId, customerTenants.id],
    }).onDelete('cascade'),
    resourceScopeCompleteCheck('billing_policies_resource_scope_complete', t),
    check('billing_policies_no_resource_scope', sql`${t.resourceType} is null`),
    check(
      'billing_policies_payer_check',
      sql`(${t.byokPayer} is null or ${t.byokPayer} in ('provider_direct', 'product_tenant', 'customer_tenant', 'platform')) and (${t.platformManagedPayer} is null or ${t.platformManagedPayer} in ('provider_direct', 'product_tenant', 'customer_tenant', 'platform'))`,
    ),
    uniqueIndex('billing_policies_owner_uq').on(t.productTenantId, sql`coalesce(${t.customerTenantId}, '')`),
  ],
);

// Platform quotas for a product (customer NULL, counting all of the product's usage) or
// one customer. Enforced before any provider call; NULL limits are unlimited.
export const usageQuotas = pgTable(
  'usage_quotas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    window: text('window').notNull(),
    maxRequests: integer('max_requests'),
    maxTokens: bigint('max_tokens', { mode: 'number' }),
    maxConcurrent: integer('max_concurrent'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'usage_quotas_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'usage_quotas_customer_fk',
      columns: [t.productTenantId, t.customerTenantId],
      foreignColumns: [customerTenants.productTenantId, customerTenants.id],
    }).onDelete('cascade'),
    resourceScopeCompleteCheck('usage_quotas_resource_scope_complete', t),
    check('usage_quotas_no_resource_scope', sql`${t.resourceType} is null`),
    check('usage_quotas_window_check', sql`${t.window} in ('day', 'month')`),
    check(
      'usage_quotas_limits_positive',
      sql`coalesce(${t.maxRequests}, 1) > 0 and coalesce(${t.maxTokens}, 1) > 0 and coalesce(${t.maxConcurrent}, 1) > 0`,
    ),
    uniqueIndex('usage_quotas_owner_window_uq').on(
      t.productTenantId,
      sql`coalesce(${t.customerTenantId}, '')`,
      t.window,
    ),
  ],
);
