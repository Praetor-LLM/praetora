import { sql } from 'drizzle-orm';
import {
  check,
  customType,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { ownerScopeColumns, resourceScopeCompleteCheck } from '../../database/owner-scope.js';
// Schema files may reference other modules' schema files for foreign keys only.
import { productTenants } from '../../tenancy/tenancy.schema.js';

// pgvector column without a fixed dimension: chunks embedded with different models (1536 vs 3072
// dimensions) coexist; comparisons are always filtered by embedding_model first.
const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => 'vector',
  toDriver: (value) => `[${value.join(',')}]`,
  fromDriver: (value) => JSON.parse(value) as number[],
});

// One row per indexed document version (ADR 0013). No original file is stored.
export const retrievalDocuments = pgTable(
  'retrieval_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    // The product's own document identifier and version (opaque to the platform).
    documentId: text('document_id').notNull(),
    version: text('version').notNull(),
    contentHash: text('content_hash').notNull(),
    status: text('status').notNull(),
    chunkCount: integer('chunk_count').notNull().default(0),
    contentChars: integer('content_chars').notNull(),
    embeddingModel: text('embedding_model'),
    chunkerVersion: text('chunker_version').notNull(),
    errorCode: text('error_code'),
    jobId: uuid('job_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'retrieval_documents_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    resourceScopeCompleteCheck('retrieval_documents_resource_scope_complete', t),
    check('retrieval_documents_status_check', sql`${t.status} in ('processing', 'ready', 'failed')`),
    uniqueIndex('retrieval_documents_owner_document_uq').on(
      t.productTenantId,
      sql`coalesce(${t.customerTenantId}, '')`,
      sql`coalesce(${t.resourceType}, '')`,
      sql`coalesce(${t.resourceId}, '')`,
      t.documentId,
    ),
  ],
);

// Chunk text (customer content: tenant-scoped, never logged) and its embedding.
export const retrievalChunks = pgTable(
  'retrieval_chunks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ...ownerScopeColumns(),
    documentId: text('document_id').notNull(),
    version: text('version').notNull(),
    contentHash: text('content_hash').notNull(),
    chunkIndex: integer('chunk_index').notNull(),
    startOffset: integer('start_offset').notNull(),
    endOffset: integer('end_offset').notNull(),
    text: text('text').notNull(),
    embedding: vector('embedding').notNull(),
    embeddingModel: text('embedding_model').notNull(),
    chunkerVersion: text('chunker_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'retrieval_chunks_product_fk',
      columns: [t.productTenantId],
      foreignColumns: [productTenants.id],
    }).onDelete('restrict'),
    resourceScopeCompleteCheck('retrieval_chunks_resource_scope_complete', t),
    check('retrieval_chunks_offsets_check', sql`${t.startOffset} >= 0 and ${t.endOffset} > ${t.startOffset}`),
    // Tenant filter first, then the model (comparable vectors), then rank (filter before ranking).
    index('retrieval_chunks_scope_model_idx').on(
      t.productTenantId,
      t.customerTenantId,
      t.resourceType,
      t.resourceId,
      t.embeddingModel,
    ),
    index('retrieval_chunks_document_idx').on(t.productTenantId, t.customerTenantId, t.documentId),
  ],
);
