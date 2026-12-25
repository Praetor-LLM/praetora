import { sql } from 'drizzle-orm';
import { check, foreignKey, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { ownerScopeColumns, resourceScopeCompleteCheck } from '../database/owner-scope.js';
// Schema files may reference other modules' schema files for foreign keys only.
import { productTenants } from '../tenancy/tenancy.schema.js';

// Append-only, tenant-scoped audit trail. No foreign key to customer tenants: history outlives
// a deleted customer until retention purges it. Metadata is validated to be flat and secret-free.
export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    outcome: text('outcome').notNull(),
    actorId: text('actor_id'),
    apiKeyId: text('api_key_id'),
    correlationId: text('correlation_id').notNull(),
    metadata: jsonb('metadata').$type<Record<string, string | number | boolean>>().notNull().default({}),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'audit_events_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    resourceScopeCompleteCheck('audit_events_resource_scope_complete', t),
    check('audit_events_outcome_check', sql`${t.outcome} in ('success', 'failure', 'denied')`),
    index('audit_events_scope_time_idx').on(t.productTenantId, t.customerTenantId, t.occurredAt),
    index('audit_events_occurred_at_idx').on(t.occurredAt),
  ],
);
