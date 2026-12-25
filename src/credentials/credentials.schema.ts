import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { ownerScopeColumns, resourceScopeCompleteCheck } from '../database/owner-scope.js';
// Schema files may reference other modules' schema files for foreign keys only.
import { customerTenants, productTenants } from '../tenancy/tenancy.schema.js';

// Provider credentials (ADR 0005/0006). Holds NO key material: the key lives in the gateway,
// and this row keeps the opaque gateway reference plus safe metadata only.
export const aiCredentials = pgTable(
  'ai_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    mode: text('mode').notNull(),
    provider: text('provider').notNull(),
    status: text('status').notNull(),
    // Opaque reference the gateway adapter interprets (Portkey provider slug, LiteLLM model group).
    // Null until provisioned.
    gatewayReference: text('gateway_reference'),
    keyHint: text('key_hint'),
    defaultModel: text('default_model'),
    // Safe, typed reason for the current status (e.g. provider_rejected_key). Never a message body.
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    // The owner attests that zero data retention is enabled on the provider account behind this
    // key (ADR 0027). Cleared on rotation: a new key may belong to another provider organization.
    zeroRetentionAttestedAt: timestamp('zero_retention_attested_at', { withTimezone: true }),
    zeroRetentionAttestedBy: text('zero_retention_attested_by'),
  },
  (t) => [
    foreignKey({
      name: 'ai_credentials_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    // A customer cannot be deleted while it still owns credentials (deprovision them first).
    foreignKey({
      name: 'ai_credentials_customer_fk',
      columns: [t.productTenantId, t.customerTenantId],
      foreignColumns: [customerTenants.productTenantId, customerTenants.id],
    }).onDelete('restrict'),
    resourceScopeCompleteCheck('ai_credentials_resource_scope_complete', t),
    // Credentials are owned by a product or a customer tenant, never a resource scope (ADR 0006).
    check('ai_credentials_no_resource_scope', sql`${t.resourceType} is null`),
    check('ai_credentials_mode_check', sql`${t.mode} in ('customer_byok', 'platform_managed')`),
    check(
      'ai_credentials_status_check',
      sql`${t.status} in ('provisioning', 'active', 'disabled', 'invalid', 'failed', 'deleting')`,
    ),
    check('ai_credentials_key_hint_check', sql`${t.keyHint} is null or length(${t.keyHint}) <= 4`),
    check(
      'ai_credentials_active_has_reference',
      sql`${t.status} not in ('active', 'disabled', 'invalid') or ${t.gatewayReference} is not null`,
    ),
    // One credential per owner and provider; NULL customer (product level) is folded so it is unique too.
    uniqueIndex('ai_credentials_owner_provider_uq').on(
      t.productTenantId,
      sql`coalesce(${t.customerTenantId}, '')`,
      t.provider,
    ),
    index('ai_credentials_status_idx').on(t.status, t.updatedAt),
  ],
);
