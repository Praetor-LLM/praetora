import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { ownerScopeColumns, resourceScopeCompleteCheck } from '../database/owner-scope.js';
// Schema files may reference other modules' schema files for foreign keys only.
import { productTenants } from '../tenancy/tenancy.schema.js';

// Data-plane tables (ADR 0023). policy_snapshots, usage_counters, ai_idempotency_keys and
// ai_inflight_leases are derived, platform-maintained data keyed by product (no owner-scope
// columns; never queried by tenants directly) and go away with their product.
// The control plane writes policy_snapshots (compiled from its own tables) and policy_snapshot_dirty (by trigger); the data plane reads snapshots and appends to the
// usage ledger, usage counters, idempotency claims and concurrency leases.

// Resolved policy documents, one per API key and per product/customer scope
// (src/data-plane/contracts/policy-snapshot.ts). Never holds secrets: keys appear as hashes only.
export const policySnapshots = pgTable(
  'policy_snapshots',
  {
    kind: text('kind').notNull(),
    snapshotKey: text('snapshot_key').notNull(),
    productTenantId: text('product_tenant_id').notNull(),
    snapshotVersion: integer('snapshot_version').notNull(),
    catalogVersion: text('catalog_version').notNull(),
    document: jsonb('document').$type<Record<string, unknown>>().notNull(),
    // Set by trigger when a source row of the product changed and the document may be out of date;
    // cleared when the compiler rewrites it. Readers fail closed on stale documents.
    stale: boolean('stale').notNull().default(false),
    compiledAt: timestamp('compiled_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'policy_snapshots_pk', columns: [t.kind, t.snapshotKey] }),
    check('policy_snapshots_kind_check', sql`${t.kind} in ('api_key', 'scope')`),
    index('policy_snapshots_product_idx').on(t.productTenantId),
    foreignKey({
      name: 'policy_snapshots_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('cascade'),
  ],
);

// Products whose snapshots must be recompiled. Written by triggers on the source tables, including
// on product deletion, so it has no foreign key.
export const policySnapshotDirty = pgTable('policy_snapshot_dirty', {
  productTenantId: text('product_tenant_id').primaryKey(),
  markedAt: timestamp('marked_at', { withTimezone: true }).notNull(),
});

// Consumption per quota window, maintained by the usage writer when it flushes the ledger.
// customer_key '' is the product-wide total.
export const usageCounters = pgTable(
  'usage_counters',
  {
    productTenantId: text('product_tenant_id').notNull(),
    customerKey: text('customer_key').notNull(),
    window: text('window').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    requests: bigint('requests', { mode: 'number' }).notNull().default(0),
    tokens: bigint('tokens', { mode: 'number' }).notNull().default(0),
  },
  (t) => [
    primaryKey({ name: 'usage_counters_pk', columns: [t.productTenantId, t.customerKey, t.window, t.windowStart] }),
    check('usage_counters_window_check', sql`${t.window} in ('day', 'month')`),
    foreignKey({
      name: 'usage_counters_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('cascade'),
  ],
);

// Idempotency claims: the one synchronous write on the request path, only for requests that send
// an idempotency key. Unique within the exact owner scope.
export const aiIdempotencyKeys = pgTable(
  'ai_idempotency_keys',
  {
    productTenantId: text('product_tenant_id').notNull(),
    customerKey: text('customer_key').notNull(),
    resourceKey: text('resource_key').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestId: uuid('request_id').notNull(),
    requestHash: text('request_hash').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'ai_idempotency_keys_pk',
      columns: [t.productTenantId, t.customerKey, t.resourceKey, t.idempotencyKey],
    }),
    foreignKey({
      name: 'ai_idempotency_keys_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('cascade'),
  ],
);

// Concurrency leases: one row per running request in a scope with a concurrency limit. Admission
// takes a transaction-level advisory lock on the scope, counts live leases and inserts one; the
// lease is deleted when the request ends. expires_at (database clock) bounds a crashed process's
// leases: expired rows do not count and are deleted by later admissions. customer_key '' is a
// product-level request.
export const aiInflightLeases = pgTable(
  'ai_inflight_leases',
  {
    requestId: uuid('request_id').primaryKey(),
    productTenantId: text('product_tenant_id').notNull(),
    customerKey: text('customer_key').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('ai_inflight_leases_scope_idx').on(t.productTenantId, t.customerKey, t.expiresAt),
    foreignKey({
      name: 'ai_inflight_leases_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('cascade'),
  ],
);

const USAGE_SOURCES = sql`('provider_reported', 'gateway_reported', 'platform_estimate', 'unavailable')`;

// One row per logical AI request (ADR 0007). Never holds prompts, inputs or outputs.
// Append-only since ADR 0023: the data plane inserts the final row once the request has finished
// (status succeeded or failed); a trigger rejects updates. Format: docs/contracts/usage-ledger.md.
export const aiRequests = pgTable(
  'ai_requests',
  {
    id: uuid('id').primaryKey(),
    ...ownerScopeColumns(),
    actorId: text('actor_id'),
    apiKeyId: text('api_key_id'),
    correlationId: text('correlation_id').notNull(),
    idempotencyKey: text('idempotency_key'),
    // SHA-256 of the canonical request, to detect an idempotency key reused for another request.
    requestHash: text('request_hash').notNull(),
    capability: text('capability').notNull(),
    capabilityVersion: integer('capability_version').notNull(),
    promptName: text('prompt_name'),
    promptVersion: integer('prompt_version'),
    // The caller marked the request as containing personal data (ADR 0027); the audit trail.
    personalData: boolean('personal_data').notNull().default(false),
    // PII was redacted before the gateway (ADR 0029), and how many of each entity type: counts
    // only, never values or positions.
    redacted: boolean('redacted').notNull().default(false),
    redactionCounts: jsonb('redaction_counts').$type<Record<string, number>>(),
    // What a web capability did (ADR 0032): counts only, e.g. pages fetched. Null for model calls.
    unitCounts: jsonb('unit_counts').$type<Record<string, number>>(),
    environment: text('environment').notNull(),
    billingPeriod: text('billing_period').notNull(),
    status: text('status').notNull(),
    errorCode: text('error_code'),
    // Final routing (the model and credential of the successful or last attempt).
    modelId: text('model_id'),
    provider: text('provider'),
    credentialId: text('credential_id'),
    credentialMode: text('credential_mode'),
    credentialOwnerCustomerId: text('credential_owner_customer_id'),
    payer: text('payer'),
    attemptCount: integer('attempt_count').notNull().default(0),
    // Usage of the successful attempt; per-attempt usage lives in ai_attempts.
    usageSource: text('usage_source').notNull().default('unavailable'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    totalTokens: integer('total_tokens'),
    // Cost only when reported or estimated, with provenance; never fabricated.
    costMicros: bigint('cost_micros', { mode: 'number' }),
    costCurrency: text('cost_currency'),
    costSource: text('cost_source'),
    latencyMs: integer('latency_ms'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    // Ledger record format (USAGE_RECORD_VERSION). Rows written before ADR 0023 are version 0.
    recordVersion: integer('record_version').notNull().default(0),
    // Set when the provider rejected this credential and the request gave up on it; the control
    // plane marks the credential invalid from this (ADR 0023).
    rejectedCredentialId: text('rejected_credential_id'),
    // Owner of that credential: null for a product-level credential.
    rejectedCredentialOwnerCustomerId: text('rejected_credential_owner_customer_id'),
  },
  (t) => [
    foreignKey({
      name: 'ai_requests_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    resourceScopeCompleteCheck('ai_requests_resource_scope_complete', t),
    check('ai_requests_status_check', sql`${t.status} in ('in_progress', 'succeeded', 'failed')`),
    check('ai_requests_usage_source_check', sql`${t.usageSource} in ${USAGE_SOURCES}`),
    check(
      'ai_requests_cost_provenance',
      sql`(${t.costMicros} is null) = (${t.costSource} is null) and (${t.costMicros} is null) = (${t.costCurrency} is null)`,
    ),
    check(
      'ai_requests_payer_check',
      sql`${t.payer} is null or ${t.payer} in ('provider_direct', 'product_tenant', 'customer_tenant', 'platform')`,
    ),
    check('ai_requests_billing_period_check', sql`${t.billingPeriod} ~ '^[0-9]{4}-[0-9]{2}$'`),
    // Idempotency keys are unique within the exact owner scope.
    uniqueIndex('ai_requests_idempotency_uq')
      .on(
        t.productTenantId,
        sql`coalesce(${t.customerTenantId}, '')`,
        sql`coalesce(${t.resourceType}, '')`,
        sql`coalesce(${t.resourceId}, '')`,
        t.idempotencyKey,
      )
      .where(sql`${t.idempotencyKey} is not null`),
    index('ai_requests_scope_period_idx').on(t.productTenantId, t.customerTenantId, t.billingPeriod),
    index('ai_requests_started_at_idx').on(t.startedAt),
  ],
);

// One row per gateway attempt (retries and fallbacks included). (request_id, attempt_number) is
// the idempotent ingestion key. Append-only like ai_requests.
export const aiAttempts = pgTable(
  'ai_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id').notNull(),
    ...ownerScopeColumns(),
    attemptNumber: integer('attempt_number').notNull(),
    modelId: text('model_id').notNull(),
    provider: text('provider').notNull(),
    credentialId: text('credential_id').notNull(),
    outcome: text('outcome').notNull(),
    durationMs: integer('duration_ms').notNull(),
    usageSource: text('usage_source').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    totalTokens: integer('total_tokens'),
    cachedInputTokens: integer('cached_input_tokens'),
    providerRequestId: text('provider_request_id'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    recordVersion: integer('record_version').notNull().default(0),
  },
  (t) => [
    foreignKey({ name: 'ai_attempts_request_fk', columns: [t.requestId], foreignColumns: [aiRequests.id] }).onDelete(
      'cascade',
    ),
    resourceScopeCompleteCheck('ai_attempts_resource_scope_complete', t),
    check('ai_attempts_usage_source_check', sql`${t.usageSource} in ${USAGE_SOURCES}`),
    check('ai_attempts_attempt_positive', sql`${t.attemptNumber} >= 1`),
    uniqueIndex('ai_attempts_request_attempt_uq').on(t.requestId, t.attemptNumber),
    index('ai_attempts_scope_idx').on(t.productTenantId, t.customerTenantId, t.startedAt),
  ],
);

// An attempt's total tokens for reports and quotas. Rows stored without a total (for example
// when the provider reports none for embeddings) count as input + output, so usage is never dropped.
export const attemptTotalTokens = sql<number>`coalesce(${aiAttempts.totalTokens}, coalesce(${aiAttempts.inputTokens}, 0) + coalesce(${aiAttempts.outputTokens}, 0))`;
