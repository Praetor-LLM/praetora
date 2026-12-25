import { sql } from 'drizzle-orm';
import {
  integer,
  date,
  uniqueIndex,
  boolean,
  check,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

// Control-plane tables owned by the tenancy module. IDs are opaque strings chosen by the
// platform operator or product (ID_PATTERN). Customer IDs are unique per product only, so the
// same ID under two products names two unrelated tenants.

export const organizations = pgTable(
  'organizations',
  {
    status: text('status').notNull().default('active'),
    policyRevision: integer('policy_revision').notNull().default(1),
    entitled: boolean('entitled').notNull().default(true),
    platformFunding: boolean('platform_funding').notNull().default(false),
    allowedModels: text('allowed_models').array(),
    provisioningKey: text('provisioning_key').unique(),
    retrieval: boolean('retrieval').notNull().default(true),
    monthlyBudgetUsd: integer('monthly_budget_usd'),
    dailyRequests: integer('daily_requests'),
    createdBy: uuid('created_by'),
    id: text('id').primaryKey(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('organization_status', sql`${t.status} in ('active','suspended')`)],
);

export const organizationAdmissions = pgTable(
  'organization_admissions',
  {
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id),
    day: date('day').notNull(),
    requests: integer('requests').notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.day] })],
);

export const productTenants = pgTable(
  'product_tenants',
  {
    id: text('id').primaryKey(),
    alias: text('alias'),
    operatorSuspended: boolean('operator_suspended').notNull().default(false),
    organizationId: text('organization_id')
      .notNull()
      .default('default')
      .references(() => organizations.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('organization_alias').on(t.organizationId, t.alias),
    index('products_by_organization').on(t.organizationId),
    check('product_tenants_status_check', sql`${t.status} in ('active', 'suspended')`),
  ],
);

export const customerTenants = pgTable(
  'customer_tenants',
  {
    productTenantId: text('product_tenant_id')
      .notNull()
      .references(() => productTenants.id, { onDelete: 'restrict' }),
    id: text('id').notNull(),
    parentCustomerTenantId: text('parent_customer_tenant_id'),
    status: text('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'customer_tenants_pk', columns: [t.productTenantId, t.id] }),
    // A parent must belong to the same product.
    foreignKey({
      name: 'customer_tenants_parent_fk',
      columns: [t.productTenantId, t.parentCustomerTenantId],
      foreignColumns: [t.productTenantId, t.id],
    }).onDelete('restrict'),
    check('customer_tenants_status_check', sql`${t.status} in ('active', 'suspended')`),
    check('customer_tenants_not_own_parent', sql`${t.parentCustomerTenantId} is distinct from ${t.id}`),
  ],
);

export const accessGrants = pgTable(
  'access_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productTenantId: text('product_tenant_id')
      .notNull()
      .references(() => productTenants.id, { onDelete: 'restrict' }),
    granteeCustomerTenantId: text('grantee_customer_tenant_id'),
    // A customer ID, '*' (all customers of the product) or NULL (product-level data).
    targetCustomerTenantId: text('target_customer_tenant_id'),
    includeResourceScoped: boolean('include_resource_scoped').notNull().default(false),
    actions: text('actions').array().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Deleting a customer removes the grants it holds.
    foreignKey({
      name: 'access_grants_grantee_fk',
      columns: [t.productTenantId, t.granteeCustomerTenantId],
      foreignColumns: [customerTenants.productTenantId, customerTenants.id],
    }).onDelete('cascade'),
    index('access_grants_lookup_idx').on(t.productTenantId, t.granteeCustomerTenantId),
    check('access_grants_actions_not_empty', sql`cardinality(${t.actions}) > 0`),
  ],
);
