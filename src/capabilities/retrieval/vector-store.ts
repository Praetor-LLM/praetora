import { type TenantScope } from '../../tenancy/index.js';

export interface ChunkRecord {
  readonly documentId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly chunkIndex: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
  readonly embedding: readonly number[];
  readonly embeddingModel: string;
  readonly chunkerVersion: string;
}

export interface ScoredChunk extends Omit<ChunkRecord, 'embedding'> {
  readonly owner: {
    readonly productTenantId: string;
    readonly customerTenantId: string | null;
    readonly resourceScope: { readonly type: string; readonly id: string } | null;
  };
  // Cosine similarity in [-1, 1]; higher is closer.
  readonly score: number;
}

// Vector store port (ADR 0008): replaceable by a dedicated vector DB. Every operation takes a
// trusted TenantScope and filters by it before ranking.
export interface VectorStore {
  // Atomically replaces all chunks of a document in this scope, but only while the document row
  // still holds this exact submission (version and content hash). The check and the write share a
  // row lock, so a concurrent delete or newer submission makes this write nothing. Returns false
  // when nothing was written.
  replaceDocument(
    scope: TenantScope,
    documentId: string,
    submission: { readonly version: string; readonly contentHash: string },
    chunks: readonly ChunkRecord[],
  ): Promise<boolean>;
  deleteDocument(scope: TenantScope, documentId: string): Promise<number>;
  // Nearest chunks among those embedded with `embeddingModel` (only comparable vectors).
  query(
    scope: TenantScope,
    embedding: readonly number[],
    embeddingModel: string,
    options: { topK: number; documentIds?: readonly string[] },
  ): Promise<ScoredChunk[]>;
}

export const VECTOR_STORE = Symbol('VECTOR_STORE');
