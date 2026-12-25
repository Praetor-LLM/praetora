import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DATABASE, type Database, ownerScopeWhere } from '../../database/index.js';
import { type TenantScope } from '../../tenancy/index.js';
import { retrievalDocuments } from './retrieval.schema.js';

export type DocumentStatus = 'processing' | 'ready' | 'failed';

export interface IndexedDocument {
  readonly documentId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly status: DocumentStatus;
  readonly chunkCount: number;
  readonly contentChars: number;
  readonly embeddingModel: string | null;
  readonly chunkerVersion: string;
  readonly errorCode: string | null;
  readonly jobId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

// Tenant-scoped document index state (no content).
@Injectable()
export class DocumentRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async get(scope: TenantScope, documentId: string): Promise<IndexedDocument | undefined> {
    const [row] = await this.db
      .select()
      .from(retrievalDocuments)
      .where(and(ownerScopeWhere(retrievalDocuments, scope), eq(retrievalDocuments.documentId, documentId)));
    return row && toDocument(row);
  }

  async list(scope: TenantScope, limit = 200): Promise<IndexedDocument[]> {
    const rows = await this.db
      .select()
      .from(retrievalDocuments)
      .where(ownerScopeWhere(retrievalDocuments, scope))
      .orderBy(desc(retrievalDocuments.updatedAt))
      .limit(limit);
    return rows.map(toDocument);
  }

  // Records a submission as processing (insert or replace the version being indexed).
  async startProcessing(
    scope: TenantScope,
    input: { documentId: string; version: string; contentHash: string; contentChars: number; chunkerVersion: string },
  ): Promise<void> {
    const values = { ...input, status: 'processing', errorCode: null, jobId: null, updatedAt: sql`now()` };
    const updated = await this.db
      .update(retrievalDocuments)
      .set(values)
      .where(and(ownerScopeWhere(retrievalDocuments, scope), eq(retrievalDocuments.documentId, input.documentId)))
      .returning({ id: retrievalDocuments.id });
    if (updated.length > 0) return;
    await this.db
      .insert(retrievalDocuments)
      .values({
        productTenantId: scope.productTenantId,
        customerTenantId: scope.customerTenantId,
        resourceType: scope.resourceScope?.type ?? null,
        resourceId: scope.resourceScope?.id ?? null,
        ...input,
        status: 'processing',
      })
      .onConflictDoNothing();
  }

  async setJob(scope: TenantScope, documentId: string, jobId: string): Promise<void> {
    await this.db
      .update(retrievalDocuments)
      .set({ jobId })
      .where(and(ownerScopeWhere(retrievalDocuments, scope), eq(retrievalDocuments.documentId, documentId)));
  }

  // Applies only if the row still expects this exact submission (a newer one may have replaced it).
  async finish(
    scope: TenantScope,
    submission: { documentId: string; version: string; contentHash: string },
    outcome: { status: 'ready'; chunkCount: number; embeddingModel: string } | { status: 'failed'; errorCode: string },
  ): Promise<boolean> {
    const rows = await this.db
      .update(retrievalDocuments)
      .set({
        status: outcome.status,
        ...(outcome.status === 'ready'
          ? { chunkCount: outcome.chunkCount, embeddingModel: outcome.embeddingModel, errorCode: null }
          : { errorCode: outcome.errorCode }),
        updatedAt: sql`now()`,
      })
      .where(
        and(
          ownerScopeWhere(retrievalDocuments, scope),
          eq(retrievalDocuments.documentId, submission.documentId),
          eq(retrievalDocuments.version, submission.version),
          eq(retrievalDocuments.contentHash, submission.contentHash),
        ),
      )
      .returning({ id: retrievalDocuments.id });
    return rows.length > 0;
  }

  async isCurrent(
    scope: TenantScope,
    submission: { documentId: string; version: string; contentHash: string },
  ): Promise<boolean> {
    const doc = await this.get(scope, submission.documentId);
    return doc?.version === submission.version && doc.contentHash === submission.contentHash;
  }

  async delete(scope: TenantScope, documentId: string): Promise<boolean> {
    const rows = await this.db
      .delete(retrievalDocuments)
      .where(and(ownerScopeWhere(retrievalDocuments, scope), eq(retrievalDocuments.documentId, documentId)))
      .returning({ id: retrievalDocuments.id });
    return rows.length > 0;
  }
}

function toDocument(row: typeof retrievalDocuments.$inferSelect): IndexedDocument {
  return {
    documentId: row.documentId,
    version: row.version,
    contentHash: row.contentHash,
    status: row.status as DocumentStatus,
    chunkCount: row.chunkCount,
    contentChars: row.contentChars,
    embeddingModel: row.embeddingModel,
    chunkerVersion: row.chunkerVersion,
    errorCode: row.errorCode,
    jobId: row.jobId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
