import { type AIModel, MODEL_ID_PATTERN, type ModelCapability } from '../ai/contracts/index.js';

// Platform model catalog. Static and reviewed: changing it is a pull request that bumps
// CATALOG_VERSION. Product- and tenant-specific choices live in model policies (data), never here.
//
// Input modalities (ADR 0026), from the providers' published model documentation as of 2026-12-17:
// OpenAI gpt-4o models accept images; Claude models accept images and PDFs. PDF/image translation
// through each gateway is documented by LiteLLM; verify live per gateway before relying on it.
//
// Only facts we rely on are recorded. `structured_output` is listed only where the provider
// accepts the OpenAI-style json_schema response format through the gateway (Anthropic models are
// listed because the gateways translate it to Anthropic's native structured output); context/output limits are omitted until
// verified; embedding dimensions are the providers' published defaults (needed for vectors).
export const CATALOG_VERSION = '2026-12-19.2';

// Zero data retention (ADR 0027) is arranged per provider organization, so it is attested on the
// credential, not recorded per model. A model carries `zeroRetentionExcluded` only when the provider
// documents it as unavailable under zero retention even on an approved account. Read 2026-12-19:
// Anthropic names only its Fable and Mythos models (none are in this catalog) and lists endpoints, not
// these chat models, as ineligible (https://platform.claude.com/docs/en/manage-claude/api-and-data-retention).
// OpenAI documents approval per organization or project and ineligible endpoints; its page could not be
// read in full from this environment, so no OpenAI model is excluded here
// (https://developers.openai.com/api/docs/guides/your-data). Re-check both before enabling a new model.

export const PLATFORM_MODELS: readonly AIModel[] = [
  {
    id: 'openai/gpt-4o-mini',
    provider: 'openai',
    capabilities: ['chat', 'structured_output', 'image_input'],
    status: 'active',
    limits: {},
  },
  {
    id: 'openai/gpt-4o',
    provider: 'openai',
    capabilities: ['chat', 'structured_output', 'image_input'],
    status: 'active',
    limits: {},
  },
  {
    id: 'openai/text-embedding-3-small',
    provider: 'openai',
    capabilities: ['embeddings'],
    status: 'active',
    limits: { embeddingDimensions: 1536 },
  },
  {
    id: 'openai/text-embedding-3-large',
    provider: 'openai',
    capabilities: ['embeddings'],
    status: 'active',
    limits: { embeddingDimensions: 3072 },
  },
  {
    id: 'anthropic/claude-sonnet-5-5',
    provider: 'anthropic',
    capabilities: ['chat', 'structured_output', 'image_input', 'document_input'],
    status: 'active',
    // Anthropic rejects a custom temperature on Claude 5.x models.
    unsupportedParameters: ['temperature'],
    // Reasoning effort (ADR 0028): LiteLLM documents reasoning_effort for Anthropic models; Claude 5.x
    // behavior through each gateway is not verified live, so no 'off' level is offered.
    reasoningEfforts: ['low', 'medium', 'high'],
    limits: {},
  },
  {
    id: 'anthropic/claude-haiku-5-5',
    provider: 'anthropic',
    capabilities: ['chat', 'structured_output', 'image_input', 'document_input'],
    status: 'active',
    // Anthropic rejects a custom temperature on Claude 5.x models.
    unsupportedParameters: ['temperature'],
    // Reasoning effort (ADR 0028): LiteLLM documents reasoning_effort for Anthropic models; Claude 5.x
    // behavior through each gateway is not verified live, so no 'off' level is offered.
    reasoningEfforts: ['low', 'medium', 'high'],
    limits: {},
  },
];

// Used when neither the customer nor the product policy sets a default for a model capability.
export const PLATFORM_DEFAULTS: Readonly<Partial<Record<ModelCapability, string>>> = {
  chat: 'openai/gpt-4o-mini',
  embeddings: 'openai/text-embedding-3-small',
};

// Model capabilities a request can be routed by (structured_output is a refinement of chat).
export const ROUTABLE_CAPABILITIES = ['chat', 'embeddings'] as const satisfies readonly ModelCapability[];

// Provided with a factory (model-policy.module.ts); tests construct it with their own models.
export class ModelCatalog {
  private readonly models: ReadonlyMap<string, AIModel>;

  constructor(
    models: readonly AIModel[] = PLATFORM_MODELS,
    private readonly defaults: Readonly<Partial<Record<ModelCapability, string>>> = PLATFORM_DEFAULTS,
    readonly version: string = CATALOG_VERSION,
  ) {
    const map = new Map<string, AIModel>();
    for (const model of models) {
      if (!MODEL_ID_PATTERN.test(model.id) || !model.id.startsWith(`${model.provider}/`)) {
        throw new Error(`Invalid catalog model ID: ${model.id}`);
      }
      if (map.has(model.id)) throw new Error(`Duplicate catalog model: ${model.id}`);
      map.set(model.id, Object.freeze({ ...model }));
    }
    for (const [capability, id] of Object.entries(defaults)) {
      const model = map.get(id);
      if (model?.status !== 'active' || !model.capabilities.includes(capability as ModelCapability)) {
        throw new Error(`Platform default for ${capability} must be an active model supporting it: ${id}`);
      }
    }
    this.models = map;
  }

  get(id: string): AIModel | undefined {
    return this.models.get(id);
  }

  // Every model except disabled ones (deprecated models stay selectable while being phased out).
  list(): AIModel[] {
    return [...this.models.values()].filter((m) => m.status !== 'disabled');
  }

  platformDefault(capability: ModelCapability): string | undefined {
    return this.defaults[capability];
  }
}
