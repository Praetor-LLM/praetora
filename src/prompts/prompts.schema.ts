import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { ownerScopeColumns, resourceScopeCompleteCheck } from '../database/owner-scope.js';
// Schema files may reference other modules' schema files for foreign keys only.
import { customerTenants, productTenants } from '../tenancy/tenancy.schema.js';

export interface StoredPromptMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StoredPromptVariable {
  name: string;
  required: boolean;
  maxLength: number;
  description?: string | undefined;
}

// Versioned prompt templates. A version's content (messages, variables, output schema,
// capability) is immutable: a trigger rejects changes; only status metadata moves.
export const promptVersions = pgTable(
  'prompt_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    name: text('name').notNull(),
    version: integer('version').notNull(),
    capability: text('capability').notNull(),
    description: text('description'),
    messages: jsonb('messages').$type<StoredPromptMessage[]>().notNull(),
    variables: jsonb('variables').$type<StoredPromptVariable[]>().notNull(),
    outputSchema: jsonb('output_schema').$type<Record<string, unknown>>(),
    // SHA-256 over the canonical content, for reproducibility checks.
    contentHash: text('content_hash').notNull(),
    status: text('status').notNull(),
    createdByApiKeyId: text('created_by_api_key_id'),
    createdByActorId: text('created_by_actor_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'prompt_versions_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'prompt_versions_customer_fk',
      columns: [t.productTenantId, t.customerTenantId],
      foreignColumns: [customerTenants.productTenantId, customerTenants.id],
    }).onDelete('cascade'),
    resourceScopeCompleteCheck('prompt_versions_resource_scope_complete', t),
    check('prompt_versions_no_resource_scope', sql`${t.resourceType} is null`),
    check('prompt_versions_status_check', sql`${t.status} in ('draft', 'active', 'retired')`),
    check('prompt_versions_version_positive', sql`${t.version} >= 1`),
    uniqueIndex('prompt_versions_owner_name_version_uq').on(
      t.productTenantId,
      sql`coalesce(${t.customerTenantId}, '')`,
      t.name,
      t.version,
    ),
  ],
);
