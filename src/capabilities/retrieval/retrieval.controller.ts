import { Body, Controller, Delete, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import { type FastifyReply } from 'fastify';
import { z } from 'zod';
import { MODEL_ID_PATTERN, toHttpError } from '../../ai/index.js';
import { clientDisconnectSignal } from '../../common/http/client-disconnect.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { Ctx, type RequestContext, RequireScopes } from '../../platform-auth/index.js';
import { ID_PATTERN } from '../../tenancy/index.js';
import { type IndexedDocument } from './document.repository.js';
import { RetrievalService } from './retrieval.service.js';

const documentId = z.string().regex(ID_PATTERN, 'must be a document ID (letters, digits, ".", "_", ":", "-")');

const ingestSchema = z.strictObject({
  documentId,
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/),
  content: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('text'), text: z.string() }),
    z.strictObject({ type: z.literal('file'), mediaType: z.string().max(100), base64: z.string() }),
  ]),
});

const querySchema = z.strictObject({
  query: z.string().min(1).max(8_000),
  topK: z.number().int().min(1).max(20).default(5),
  documentIds: z.array(documentId).min(1).max(100).optional(),
});

const answerSchema = z.strictObject({
  question: z.string().min(1).max(8_000),
  topK: z.number().int().min(1).max(20).default(5),
  model: z.string().regex(MODEL_ID_PATTERN).optional(),
  documentIds: z.array(documentId).min(1).max(100).optional(),
});

function documentView(d: IndexedDocument & { stale: boolean }) {
  return {
    documentId: d.documentId,
    version: d.version,
    status: d.status,
    chunkCount: d.chunkCount,
    contentChars: d.contentChars,
    contentHash: d.contentHash,
    embeddingModel: d.embeddingModel,
    chunkerVersion: d.chunkerVersion,
    stale: d.stale,
    errorCode: d.errorCode,
    jobId: d.jobId,
    updatedAt: d.updatedAt.toISOString(),
  };
}

async function aiEdge<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: unknown) {
    // AI errors, snapshot lag and usage backpressure keep their documented codes.
    throw toHttpError(err);
  }
}

// Embeddings and tenant-isolated retrieval (docs/retrieval.md). Everything is scoped to the
// caller's trusted product/customer/resource scope.
@Controller('retrieval')
export class RetrievalController {
  constructor(private readonly retrieval: RetrievalService) {}

  @Post('documents')
  @HttpCode(202)
  @RequireScopes('documents:write')
  ingest(@Ctx() ctx: RequestContext, @Body(new ZodValidationPipe(ingestSchema)) body: z.output<typeof ingestSchema>) {
    return this.retrieval.ingest(ctx, body);
  }

  @Get('documents')
  @RequireScopes('documents:read')
  async list(@Ctx() ctx: RequestContext) {
    return { documents: (await this.retrieval.list(ctx)).map(documentView) };
  }

  @Get('documents/:documentId')
  @RequireScopes('documents:read')
  async get(@Ctx() ctx: RequestContext, @Param('documentId', new ZodValidationPipe(documentId)) id: string) {
    return documentView(await this.retrieval.get(ctx, id));
  }

  @Delete('documents/:documentId')
  @HttpCode(204)
  @RequireScopes('documents:write')
  async remove(@Ctx() ctx: RequestContext, @Param('documentId', new ZodValidationPipe(documentId)) id: string) {
    await this.retrieval.delete(ctx, id);
  }

  @Post('query')
  @HttpCode(200)
  @RequireScopes('documents:read')
  query(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(querySchema)) body: z.output<typeof querySchema>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return aiEdge(() => this.retrieval.query(ctx, body, clientDisconnectSignal(reply)));
  }

  @Post('answer')
  @HttpCode(200)
  @RequireScopes('documents:read', 'ai:invoke')
  answer(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(answerSchema)) body: z.output<typeof answerSchema>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return aiEdge(() => this.retrieval.answer(ctx, body, clientDisconnectSignal(reply)));
  }
}
