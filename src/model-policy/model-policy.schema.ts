import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { type RedactionPolicy } from '../ai/contracts/index.js';
import { ownerScopeColumns, resourceScopeCompleteCheck } from '../database/owner-scope.js';
// Schema files may reference other modules' schema files for foreign keys only.
import { customerTenants, productTenants } from '../tenancy/tenancy.schema.js';

// Model selection policy of a product (customer NULL) or one of its customers. NULL
// fields inherit: customer → product → platform catalog defaults.
export const modelPolicies = pgTable(
  'model_policies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    // Catalog model IDs this owner may use; NULL = no restriction at this level.
    allowedModels: text('allowed_models').array(),
    // Default model per routable model capability, e.g. {"chat": "openai/gpt-4o-mini"}.
    defaultModels: jsonb('default_models').$type<Record<string, string>>().notNull().default({}),
    // Ordered fallback models per routable model capability, e.g. {"chat": ["anthropic/claude-haiku-5-5"]}.
    // Used only when no model was requested.
    fallbackModels: jsonb('fallback_models').$type<Record<string, string[]>>().notNull().default({}),
    // Whether customer requests may fall back to the product's credential: 'none' | 'product'.
    credentialFallback: text('credential_fallback'),
    // Providers whose product credential customers may use when the fallback is 'product'; NULL =
    // no restriction at this level.
    fallbackProviders: text('fallback_providers').array(),
    // Product policy only (ADR 0027): whether requests marked as personal data are accepted.
    personalDataMode: boolean('personal_data_mode').notNull().default(false),
    // Product policy only (ADR 0029): PII redaction before the gateway. NULL = off. Settings
    // only (mode, entity types, language, document modes, custom patterns): never values.
    redaction: jsonb('redaction').$type<RedactionPolicy>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'model_policies_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    // Policies belong to their customer and go with it.
    foreignKey({
      name: 'model_policies_customer_fk',
      columns: [t.productTenantId, t.customerTenantId],
      foreignColumns: [customerTenants.productTenantId, customerTenants.id],
    }).onDelete('cascade'),
    resourceScopeCompleteCheck('model_policies_resource_scope_complete', t),
    check('model_policies_no_resource_scope', sql`${t.resourceType} is null`),
    check(
      'model_policies_credential_fallback_check',
      sql`${t.credentialFallback} is null or ${t.credentialFallback} in ('none', 'product')`,
    ),
    uniqueIndex('model_policies_owner_uq').on(t.productTenantId, sql`coalesce(${t.customerTenantId}, '')`),
  ],
);
