import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { ownerScopeColumns, resourceScopeCompleteCheck } from '../database/owner-scope.js';
// Schema files may reference other modules' schema files for foreign keys only.
import { productTenants } from '../tenancy/tenancy.schema.js';

// Durable, tenant-scoped jobs (ADR 0014). `payload` may carry customer content (ADR
// 0013) and is cleared when the job reaches a terminal state; it is never logged.
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    type: text('type').notNull(),
    status: text('status').notNull(),
    payload: jsonb('payload'),
    payloadBytes: integer('payload_bytes').notNull(),
    // Small, safe result (counts, IDs). Never content.
    result: jsonb('result').$type<Record<string, string | number | boolean | null>>(),
    errorCode: text('error_code'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull(),
    timeoutMs: integer('timeout_ms').notNull(),
    idempotencyKey: text('idempotency_key'),
    // Trusted context reference (no secrets); re-validated at execution.
    contextRef: jsonb('context_ref').notNull(),
    correlationId: text('correlation_id').notNull(),
    cancelRequested: boolean('cancel_requested').notNull().default(false),
    runAfter: timestamp('run_after', { withTimezone: true }).notNull().defaultNow(),
    lockedBy: text('locked_by'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'jobs_product_fk', columns: [t.productTenantId], foreignColumns: [productTenants.id] }).onDelete(
      'restrict',
    ),
    resourceScopeCompleteCheck('jobs_resource_scope_complete', t),
    check('jobs_status_check', sql`${t.status} in ('queued', 'running', 'succeeded', 'failed', 'cancelled')`),
    check('jobs_attempts_check', sql`${t.attempts} >= 0 and ${t.maxAttempts} >= 1`),
    // Terminal jobs hold no payload (raw content is deleted when processing finishes).
    check('jobs_terminal_no_payload', sql`${t.status} in ('queued', 'running') or ${t.payload} is null`),
    uniqueIndex('jobs_idempotency_uq')
      .on(
        t.productTenantId,
        sql`coalesce(${t.customerTenantId}, '')`,
        sql`coalesce(${t.resourceType}, '')`,
        sql`coalesce(${t.resourceId}, '')`,
        t.type,
        t.idempotencyKey,
      )
      .where(sql`${t.idempotencyKey} is not null`),
    index('jobs_claim_idx').on(t.status, t.runAfter),
    index('jobs_scope_idx').on(t.productTenantId, t.customerTenantId, t.createdAt),
  ],
);
