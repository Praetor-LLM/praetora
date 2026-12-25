import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post } from '@nestjs/common';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { Ctx, type RequestContext, RequireScopes } from '../platform-auth/index.js';
import { type StoredPromptVersion } from './prompt.repository.js';
import { PromptService } from './prompt.service.js';
import { type PromptVersionInput, promptVersionInputSchema } from './prompt-template.js';

function toResponse(v: StoredPromptVersion) {
  return {
    name: v.name,
    version: v.version,
    capability: v.capability,
    description: v.description,
    status: v.status,
    messages: v.messages,
    variables: v.variables,
    outputSchema: v.outputSchema,
    contentHash: v.contentHash,
    customerTenantId: v.owner.customerTenantId,
    createdAt: v.createdAt.toISOString(),
    activatedAt: v.activatedAt?.toISOString() ?? null,
    retiredAt: v.retiredAt?.toISOString() ?? null,
  };
}

// Prompt templates (docs/prompts.md). The owner level is the caller's trusted scope.
@Controller('prompts')
export class PromptsController {
  constructor(private readonly prompts: PromptService) {}

  @Post()
  @RequireScopes('prompts:manage')
  async create(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(promptVersionInputSchema)) body: PromptVersionInput,
  ) {
    return toResponse(await this.prompts.create(ctx, body));
  }

  @Get()
  @RequireScopes('prompts:read')
  async list(@Ctx() ctx: RequestContext) {
    return { prompts: (await this.prompts.list(ctx)).map(toResponse) };
  }

  @Get(':name/versions')
  @RequireScopes('prompts:read')
  async versions(@Ctx() ctx: RequestContext, @Param('name') name: string) {
    return { versions: (await this.prompts.versions(ctx, name)).map(toResponse) };
  }

  @Get(':name/versions/:version')
  @RequireScopes('prompts:read')
  async get(@Ctx() ctx: RequestContext, @Param('name') name: string, @Param('version', ParseIntPipe) version: number) {
    return toResponse(await this.prompts.get(ctx, name, version));
  }

  @Post(':name/versions/:version/activate')
  @HttpCode(200)
  @RequireScopes('prompts:manage')
  async activate(
    @Ctx() ctx: RequestContext,
    @Param('name') name: string,
    @Param('version', ParseIntPipe) version: number,
  ) {
    return toResponse(await this.prompts.activate(ctx, name, version));
  }

  @Post(':name/versions/:version/retire')
  @HttpCode(200)
  @RequireScopes('prompts:manage')
  async retire(
    @Ctx() ctx: RequestContext,
    @Param('name') name: string,
    @Param('version', ParseIntPipe) version: number,
  ) {
    return toResponse(await this.prompts.retire(ctx, name, version));
  }
}
