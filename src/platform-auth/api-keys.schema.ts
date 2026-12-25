import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
// Schema files may reference other modules' schema files for foreign keys only.
import { productTenants } from '../tenancy/tenancy.schema.js';

// Platform API keys (product → Praetor LLM). Only the SHA-256 hash of the secret is stored; the
// plaintext key is returned once at issuance and never persisted or logged.
export const platformApiKeys = pgTable(
  'platform_api_keys',
  {
    keyId: text('key_id').primaryKey(),
    productTenantId: text('product_tenant_id')
      .notNull()
      .references(() => productTenants.id, { onDelete: 'restrict' }),
    issuerId: uuid('issuer_id'),
    purpose: text('purpose').$type<'service' | 'personal' | 'legacy'>().notNull().default('legacy'),
    responsibleOwner: text('responsible_owner'),
    name: text('name').notNull(),
    secretHash: text('secret_hash').notNull(),
    scopes: text('scopes').array().notNull(),
    status: text('status').notNull().default('active'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    // NULL = any customer of the product / any resource type; empty array = none.
    allowedCustomerTenantIds: text('allowed_customer_tenant_ids').array(),
    allowedResourceTypes: text('allowed_resource_types').array(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    index('platform_api_keys_product_idx').on(t.productTenantId),
    check(
      'key_purpose',
      sql`${t.purpose} in ('legacy','service') or (${t.purpose}='personal' and ${t.issuerId} is not null and ${t.expiresAt} is not null)`,
    ),
    check('platform_api_keys_key_id_format', sql`${t.keyId} ~ '^[0-9a-f]{24}$'`),
    check('platform_api_keys_secret_hash_format', sql`${t.secretHash} ~ '^[0-9a-f]{64}$'`),
    check('platform_api_keys_status_check', sql`${t.status} in ('active', 'revoked')`),
    check('platform_api_keys_revoked_at_check', sql`(${t.status} = 'revoked') = (${t.revokedAt} is not null)`),
  ],
);
