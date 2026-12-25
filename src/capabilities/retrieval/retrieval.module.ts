import { Module } from '@nestjs/common';
import { AiModule } from '../../ai/index.js';
import { ModelPolicyModule } from '../../model-policy/index.js';
import { TenancyModule } from '../../tenancy/index.js';
import { DocumentRepository } from './document.repository.js';
import { PgVectorStore } from './pgvector-store.js';
import { RetrievalController } from './retrieval.controller.js';
import { RetrievalService } from './retrieval.service.js';
import { VECTOR_STORE } from './vector-store.js';

// First reusable capability: embeddings and tenant-isolated retrieval on pgvector,
// behind the VectorStore port. Uses AiService for every model call and the global JobsModule for
// ingestion. Requires the global DatabaseModule.
@Module({
  imports: [TenancyModule, AiModule, ModelPolicyModule],
  controllers: [RetrievalController],
  providers: [
    DocumentRepository,
    PgVectorStore,
    { provide: VECTOR_STORE, useExisting: PgVectorStore },
    RetrievalService,
  ],
  exports: [RetrievalService, VECTOR_STORE],
})
export class RetrievalModule {}
