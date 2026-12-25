import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { Ctx, type RequestContext, RequireScopes } from '../platform-auth/index.js';
import { JobQueue } from './job-queue.js';
import { type Job } from './job.repository.js';

const pageQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
});

// Safe view: status, attempts, safe error code and result. Never the payload.
function toResponse(job: Job) {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    errorCode: job.errorCode,
    result: job.result,
    cancelRequested: job.cancelRequested,
    payloadBytes: job.payloadBytes,
    correlationId: job.correlationId,
    customerTenantId: job.owner.customerTenantId,
    resourceScope: job.owner.resourceScope,
    createdAt: job.createdAt.toISOString(),
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
  };
}

// Job status and cancellation (docs/jobs.md). Jobs are created by capabilities, not here.
@Controller('jobs')
export class JobsController {
  constructor(private readonly queue: JobQueue) {}

  @Get()
  @RequireScopes('jobs:read')
  async list(@Ctx() ctx: RequestContext, @Query(new ZodValidationPipe(pageQuery)) q: z.output<typeof pageQuery>) {
    const rows = await this.queue.list(ctx, {
      ...(q.limit !== undefined && { limit: q.limit }),
      ...(q.before !== undefined && { before: new Date(q.before) }),
    });
    return { jobs: rows.map(toResponse) };
  }

  @Get(':id')
  @RequireScopes('jobs:read')
  async get(@Ctx() ctx: RequestContext, @Param('id') id: string) {
    return toResponse(await this.queue.get(ctx, id));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequireScopes('jobs:manage')
  async cancel(@Ctx() ctx: RequestContext, @Param('id') id: string) {
    return toResponse(await this.queue.cancel(ctx, id));
  }
}
