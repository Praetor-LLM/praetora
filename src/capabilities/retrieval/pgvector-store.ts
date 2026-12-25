import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DATABASE, type Database, ownerScopeWhere } from '../../database/index.js';
import { type TenantScope } from '../../tenancy/index.js';
import { retrievalChunks, retrievalDocuments } from './retrieval.schema.js';
import { type ChunkRecord, type ScoredChunk, type VectorStore } from './vector-store.js';

// pgvector implementation. Exact cosine search after the tenant and model filter: correct and
// simple at the initial scale. Approximate indexes (HNSW per embedding dimension) are a later
// optimization behind the same port.
@Injectable()
export class PgVectorStore implements VectorStore {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async replaceDocument(
    scope: TenantScope,
    documentId: string,
    submission: { readonly version: string; readonly contentHash: string },
    chunks: readonly ChunkRecord[],
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // Lock the document row for this exact submission. DELETE removes the row first, so after it
      // commits this finds nothing and writes nothing; if this commits first, DELETE then removes
      // the chunks written here.
      const [current] = await tx
        .select({ id: retrievalDocuments.id })
        .from(retrievalDocuments)
        .where(
          and(
            ownerScopeWhere(retrievalDocuments, scope),
            eq(retrievalDocuments.documentId, documentId),
            eq(retrievalDocuments.version, submission.version),
            eq(retrievalDocuments.contentHash, submission.contentHash),
          ),
        )
        .for('update');
      if (current === undefined) return false;
      await tx
        .delete(retrievalChunks)
        .where(and(ownerScopeWhere(retrievalChunks, scope), eq(retrievalChunks.documentId, documentId)));
      for (let i = 0; i < chunks.length; i += 100) {
        await tx.insert(retrievalChunks).values(
          chunks.slice(i, i + 100).map((c) => ({
            productTenantId: scope.productTenantId,
            customerTenantId: scope.customerTenantId,
            resourceType: scope.resourceScope?.type ?? null,
            resourceId: scope.resourceScope?.id ?? null,
            documentId,
            version: c.version,
            contentHash: c.contentHash,
            chunkIndex: c.chunkIndex,
            startOffset: c.startOffset,
            endOffset: c.endOffset,
            text: c.text,
            embedding: [...c.embedding],
            embeddingModel: c.embeddingModel,
            chunkerVersion: c.chunkerVersion,
          })),
        );
      }
      return true;
    });
  }

  async deleteDocument(scope: TenantScope, documentId: string): Promise<number> {
    const rows = await this.db
      .delete(retrievalChunks)
      .where(and(ownerScopeWhere(retrievalChunks, scope), eq(retrievalChunks.documentId, documentId)))
      .returning({ id: retrievalChunks.id });
    return rows.length;
  }

  async query(
    scope: TenantScope,
    embedding: readonly number[],
    embeddingModel: string,
    options: { topK: number; documentIds?: readonly string[] },
  ): Promise<ScoredChunk[]> {
    const target = `[${embedding.join(',')}]`;
    const distance = sql<number>`${retrievalChunks.embedding} <=> ${target}::vector`;
    const rows = await this.db
      .select({
        productTenantId: retrievalChunks.productTenantId,
        customerTenantId: retrievalChunks.customerTenantId,
        resourceType: retrievalChunks.resourceType,
        resourceId: retrievalChunks.resourceId,
        documentId: retrievalChunks.documentId,
        version: retrievalChunks.version,
        contentHash: retrievalChunks.contentHash,
        chunkIndex: retrievalChunks.chunkIndex,
        startOffset: retrievalChunks.startOffset,
        endOffset: retrievalChunks.endOffset,
        text: retrievalChunks.text,
        embeddingModel: retrievalChunks.embeddingModel,
        chunkerVersion: retrievalChunks.chunkerVersion,
        distance,
      })
      .from(retrievalChunks)
      .where(
        and(
          ownerScopeWhere(retrievalChunks, scope),
          eq(retrievalChunks.embeddingModel, embeddingModel),
          sql`vector_dims(${retrievalChunks.embedding}) = ${embedding.length}`,
          options.documentIds === undefined ? undefined : inArray(retrievalChunks.documentId, [...options.documentIds]),
        ),
      )
      .orderBy(distance)
      .limit(options.topK);
    return rows.map((r) => ({
      owner: {
        productTenantId: r.productTenantId,
        customerTenantId: r.customerTenantId,
        resourceScope:
          r.resourceType === null || r.resourceId === null ? null : { type: r.resourceType, id: r.resourceId },
      },
      documentId: r.documentId,
      version: r.version,
      contentHash: r.contentHash,
      chunkIndex: r.chunkIndex,
      startOffset: r.startOffset,
      endOffset: r.endOffset,
      text: r.text,
      embeddingModel: r.embeddingModel,
      chunkerVersion: r.chunkerVersion,
      score: 1 - Number(r.distance),
    }));
  }
}
