import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AiError, type PromptReference } from '../ai/contracts/index.js';
import { AuditEventRepository } from '../audit/index.js';
import { type ApiErrorPayload } from '../common/http/api-error.js';
import { type RequestContext } from '../platform-auth/index.js';
import {
  AuthorizationService,
  type PlatformAction,
  tenantScopeFromContext,
  type TenantScope,
  trustedProductScope,
} from '../tenancy/index.js';
import { PromptRepository, type PromptStatus, type StoredPromptVersion } from './prompt.repository.js';
import { contentHash, type PromptVersionInput, renderMessages, validateTemplate } from './prompt-template.js';

export interface RenderedPromptResult {
  readonly name: string;
  readonly version: number;
  readonly capability: string;
  readonly messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[];
  readonly outputSchema: Readonly<Record<string, unknown>> | null;
}

// Prompt templates. Versions are immutable and pinned by requests; only their status
// moves (draft → active → retired). Prompts belong to a product or one of its customers.
// Template text is product configuration; variable values are untrusted request data.
@Injectable()
export class PromptService {
  constructor(
    private readonly repository: PromptRepository,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditEventRepository,
  ) {}

  async create(ctx: RequestContext, input: PromptVersionInput): Promise<StoredPromptVersion> {
    const scope = await this.ownerScope(ctx, 'prompts:manage');
    const problems = validateTemplate(input);
    if (problems.length > 0) {
      const payload: ApiErrorPayload = {
        code: 'invalid_prompt',
        message: 'The prompt template is not valid',
        details: problems,
      };
      throw new BadRequestException(payload);
    }
    const outputSchema = input.outputSchema ?? null;
    const variables = input.variables.map((v) => ({
      name: v.name,
      required: v.required,
      maxLength: v.maxLength,
      ...(v.description !== undefined && { description: v.description }),
    }));
    const created = await this.repository.append(scope, {
      name: input.name,
      capability: input.capability,
      description: input.description ?? null,
      messages: input.messages,
      variables,
      outputSchema,
      contentHash: contentHash({ capability: input.capability, messages: input.messages, variables, outputSchema }),
      status: input.activate ? 'active' : 'draft',
      createdByApiKeyId: ctx.principal.apiKeyId,
      createdByActorId: ctx.actorId,
    });
    await this.record(ctx, scope, 'prompt.version_created', created);
    return created;
  }

  async list(ctx: RequestContext): Promise<StoredPromptVersion[]> {
    return this.repository.list(await this.ownerScope(ctx, 'prompts:read'));
  }

  async versions(ctx: RequestContext, name: string): Promise<StoredPromptVersion[]> {
    const versions = await this.repository.listVersions(await this.ownerScope(ctx, 'prompts:read'), name);
    if (versions.length === 0) throw notFound();
    return versions;
  }

  async get(ctx: RequestContext, name: string, version: number): Promise<StoredPromptVersion> {
    const found = await this.repository.get(await this.ownerScope(ctx, 'prompts:read'), name, version);
    if (found === undefined) throw notFound();
    return found;
  }

  async activate(ctx: RequestContext, name: string, version: number): Promise<StoredPromptVersion> {
    return this.transition(ctx, name, version, ['draft'], 'active', 'prompt.version_activated');
  }

  async retire(ctx: RequestContext, name: string, version: number): Promise<StoredPromptVersion> {
    return this.transition(ctx, name, version, ['draft', 'active'], 'retired', 'prompt.version_retired');
  }

  // PromptResolver (src/ai/prompt-resolver.ts). The caller's own level first (customer), then
  // the product's prompts; never another customer's. Only active versions render.
  async render(ctx: RequestContext, reference: PromptReference): Promise<RenderedPromptResult> {
    const own = tenantScopeFromContext({ ...ctx, resourceScope: null });
    const found =
      (await this.repository.get(own, reference.name, reference.version)) ??
      (ctx.customerTenantId === null
        ? undefined
        : await this.repository.get(trustedProductScope(ctx.productTenantId), reference.name, reference.version));
    if (found === undefined) throw new AiError('validation', 'Unknown prompt name or version');
    if (found.status !== 'active') throw new AiError('validation', 'The prompt version is not active');
    return {
      name: found.name,
      version: found.version,
      capability: found.capability,
      messages: renderMessages(found.messages, found.variables, reference.variables),
      outputSchema: found.outputSchema,
    };
  }

  private async transition(
    ctx: RequestContext,
    name: string,
    version: number,
    from: PromptStatus[],
    to: PromptStatus,
    action: string,
  ): Promise<StoredPromptVersion> {
    const scope = await this.ownerScope(ctx, 'prompts:manage');
    const updated = await this.repository.setStatus(scope, name, version, from, to);
    if (updated === undefined) {
      if ((await this.repository.get(scope, name, version)) === undefined) throw notFound();
      const payload: ApiErrorPayload = {
        code: 'prompt_state_conflict',
        message: 'The prompt version is not in a state that allows this operation',
      };
      throw new ConflictException(payload);
    }
    await this.record(ctx, scope, action, updated);
    return updated;
  }

  private async ownerScope(ctx: RequestContext, action: PlatformAction): Promise<TenantScope> {
    await this.authz.authorizeOrThrow(ctx, action);
    if (ctx.resourceScope !== null) {
      const payload: ApiErrorPayload = {
        code: 'prompt_scope_not_supported',
        message: 'Prompts are managed at product or customer tenant level, not for a resource scope',
      };
      throw new BadRequestException(payload);
    }
    return tenantScopeFromContext(ctx);
  }

  private async record(ctx: RequestContext, scope: TenantScope, action: string, version: StoredPromptVersion) {
    await this.audit.append(scope, {
      action,
      targetType: 'prompt_version',
      targetId: `${version.name}:${version.version}`.slice(0, 128),
      outcome: 'success',
      actorId: ctx.actorId,
      apiKeyId: ctx.principal.apiKeyId,
      correlationId: ctx.correlationId,
      metadata: { status: version.status, hash: version.contentHash.slice(0, 16) },
    });
  }
}

function notFound(): NotFoundException {
  const payload: ApiErrorPayload = { code: 'not_found', message: 'Resource not found' };
  return new NotFoundException(payload);
}
