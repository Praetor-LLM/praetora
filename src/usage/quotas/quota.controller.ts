import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { Ctx, type RequestContext, RequireScopes } from '../../platform-auth/index.js';
import { QuotaService } from './quota.service.js';

const limitsSchema = z.strictObject({
  maxRequests: z.number().int().min(1).max(1_000_000_000).nullable().default(null),
  maxTokens: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable().default(null),
  maxConcurrent: z.number().int().min(1).max(10_000).nullable().default(null),
});
const windowSchema = z.enum(['day', 'month']);

// Platform quotas (docs/resilient-inference.md). The level is the caller's trusted scope.
@Controller('quotas')
export class QuotaController {
  constructor(private readonly quotas: QuotaService) {}

  @Get()
  @RequireScopes('usage:read')
  async list(@Ctx() ctx: RequestContext) {
    return { quotas: await this.quotas.view(ctx) };
  }

  // All limits null removes the quota for that window.
  @Put(':window')
  @RequireScopes('billing:manage')
  async put(
    @Ctx() ctx: RequestContext,
    @Param('window', new ZodValidationPipe(windowSchema)) window: z.output<typeof windowSchema>,
    @Body(new ZodValidationPipe(limitsSchema)) limits: z.output<typeof limitsSchema>,
  ) {
    return { quotas: await this.quotas.put(ctx, window, limits) };
  }
}
