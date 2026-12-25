import { Body, Controller, Get, Put } from '@nestjs/common';
import { z } from 'zod';
import {
  type AIModel,
  DEFAULT_REDACTION_POLICY,
  MODEL_ID_PATTERN,
  redactionPolicySchema,
} from '../ai/contracts/index.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { CREDENTIAL_PROVIDERS } from '../gateway/index.js';
import { Ctx, type RequestContext, RequireScopes } from '../platform-auth/index.js';
import { type EffectivePolicy, ModelPolicyService, type PolicyView } from './model-policy.service.js';

const modelId = z.string().regex(MODEL_ID_PATTERN, 'must be a model ID such as openai/gpt-4o-mini');

const modelPolicySchema = z.strictObject({
  // null or omitted = no restriction at this level.
  allowedModels: z.array(modelId).max(100).nullable().default(null),
  defaultModels: z.record(z.string().max(32), modelId).default({}),
  // Ordered, policy-approved fallbacks per capability, used only when no model is requested.
  fallbackModels: z.record(z.string().max(32), z.array(modelId).max(5)).default({}),
  // null or omitted = inherit (customer → product → 'none').
  credentialFallback: z.enum(['none', 'product']).nullable().default(null),
  // Which providers' product credentials the fallback covers; null or omitted = all of them.
  fallbackProviders: z.array(z.enum(CREDENTIAL_PROVIDERS)).max(CREDENTIAL_PROVIDERS.length).nullable().default(null),
  // Product policy only: accept requests marked dataClass 'personal' (ADR 0027). Off by default.
  personalDataMode: z.boolean().default(false),
  // Product policy only: PII redaction before the gateway (ADR 0029). Off by default.
  redaction: redactionPolicySchema.default(DEFAULT_REDACTION_POLICY),
});

interface ModelSummary {
  readonly id: string;
  readonly provider: string;
  readonly capabilities: readonly string[];
  readonly status: string;
  readonly limits: AIModel['limits'];
  // Request parameters this model rejects; a request that sets one fails with ai_validation.
  readonly unsupportedParameters: readonly string[];
  // Reasoning efforts the model accepts in input.reasoning (ADR 0028); empty when it accepts none.
  readonly reasoningEfforts: readonly string[];
  // Set when the provider documents the model as unavailable under zero data retention (ADR 0027).
  readonly zeroRetentionExcluded: { readonly source: string; readonly verifiedOn: string } | null;
  readonly defaultFor: readonly string[];
}

function models(effective: EffectivePolicy): ModelSummary[] {
  return effective.allowedModels.map((m) => ({
    id: m.id,
    provider: m.provider,
    capabilities: m.capabilities,
    status: m.status,
    limits: m.limits,
    unsupportedParameters: m.unsupportedParameters ?? [],
    reasoningEfforts: m.reasoningEfforts ?? [],
    zeroRetentionExcluded: m.zeroRetentionExcluded ?? null,
    defaultFor: Object.entries(effective.defaults)
      .filter(([, d]) => d.modelId === m.id)
      .map(([capability]) => capability),
  }));
}

function policyResponse(view: PolicyView) {
  return {
    level: view.level,
    policy: view.policy,
    updatedAt: view.updatedAt?.toISOString() ?? null,
    effective: {
      allowedModels: view.effective.allowedModels.map((m) => m.id),
      defaults: view.effective.defaults,
      fallbacks: view.effective.fallbacks,
      credentialFallback: view.effective.credentialFallback,
      fallbackProviders: view.effective.fallbackProviders,
      personalDataMode: view.effective.personalDataMode,
      redaction: view.effective.redaction,
    },
    catalogVersion: view.catalogVersion,
  };
}

// Model discovery and model policy (docs/model-policy.md). The policy level is the caller's
// trusted scope: the product, or the customer in x-customer-tenant-id.
@Controller()
export class ModelPolicyController {
  constructor(private readonly policies: ModelPolicyService) {}

  @Get('models')
  @RequireScopes('models:read')
  async list(@Ctx() ctx: RequestContext): Promise<{ models: ModelSummary[]; catalogVersion: string }> {
    const { effective, catalogVersion } = await this.policies.listModels(ctx);
    return { models: models(effective), catalogVersion };
  }

  @Get('model-policy')
  @RequireScopes('models:read')
  async get(@Ctx() ctx: RequestContext) {
    return policyResponse(await this.policies.view(ctx));
  }

  @Put('model-policy')
  @RequireScopes('models:manage')
  async put(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(modelPolicySchema)) body: z.output<typeof modelPolicySchema>,
  ) {
    return policyResponse(await this.policies.put(ctx, body));
  }
}
