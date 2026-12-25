import {
  AiError,
  CAPABILITY_ID_PATTERN,
  type CapabilityDefinition,
  type CapabilitySummary,
  type EndpointCapability,
  textEmbedInputSchema,
  textGenerateInputSchema,
} from '../../ai/contracts/index.js';

// Built-in, product-agnostic capabilities. Capability modules (e.g. retrieval)
// register more definitions at startup.
export const BUILT_IN_CAPABILITIES: readonly CapabilityDefinition[] = [
  {
    id: 'text.generate',
    version: 1,
    status: 'ga',
    description: 'Generate text (or structured JSON) from a list of chat messages.',
    operation: 'chat',
    requiredScope: 'ai:invoke',
    requiredModelCapability: 'chat',
    supportsStructuredOutput: true,
    inputSchema: textGenerateInputSchema,
    defaultTimeoutMs: 60_000,
    maxTimeoutMs: 300_000,
    maxInputChars: 400_000,
  },
  {
    id: 'text.embed',
    version: 1,
    status: 'ga',
    description: 'Create embedding vectors for one or more texts.',
    operation: 'embedding',
    requiredScope: 'ai:invoke',
    requiredModelCapability: 'embeddings',
    supportsStructuredOutput: false,
    inputSchema: textEmbedInputSchema,
    defaultTimeoutMs: 30_000,
    maxTimeoutMs: 120_000,
    maxInputChars: 1_000_000,
  },
];

// Versioned capability catalogue. Lookups without a version resolve to the newest
// non-deprecated version; deprecated versions stay callable when requested explicitly.

export class CapabilityRegistry {
  private readonly definitions = new Map<string, CapabilityDefinition>();
  private readonly endpoints = new Map<string, EndpointCapability>();

  constructor() {
    for (const definition of BUILT_IN_CAPABILITIES) this.register(definition);
  }

  register(definition: CapabilityDefinition): void {
    if (!CAPABILITY_ID_PATTERN.test(definition.id) || !Number.isInteger(definition.version) || definition.version < 1) {
      throw new Error(`Invalid capability definition: ${definition.id}@${definition.version}`);
    }
    if (definition.defaultTimeoutMs > definition.maxTimeoutMs) {
      throw new Error(`Capability ${definition.id}@${definition.version}: default timeout exceeds maximum`);
    }
    const key = `${definition.id}@${definition.version}`;
    if (this.definitions.has(key)) throw new Error(`Capability ${key} is already registered`);
    this.definitions.set(key, Object.freeze({ ...definition }));
  }

  // Lists a capability that has its own endpoint. resolve() never returns it, so it cannot be
  // called through /v1/ai/invoke.
  registerEndpoint(capability: EndpointCapability): void {
    const key = `${capability.id}@${capability.version}`;
    if (!CAPABILITY_ID_PATTERN.test(capability.id)) throw new Error(`Invalid capability definition: ${key}`);
    if (this.definitions.has(key) || this.endpoints.has(key))
      throw new Error(`Capability ${key} is already registered`);
    this.endpoints.set(key, Object.freeze({ ...capability }));
  }

  // Throws AiError('validation') for unknown capabilities/versions.
  resolve(id: string, version?: number): CapabilityDefinition {
    if (version !== undefined) {
      const exact = this.definitions.get(`${id}@${version}`);
      if (exact) return exact;
    } else {
      const candidates = [...this.definitions.values()]
        .filter((d) => d.id === id && d.status !== 'deprecated')
        .sort((a, b) => b.version - a.version);
      if (candidates[0]) return candidates[0];
    }
    const endpoint = [...this.endpoints.values()].find((e) => e.id === id);
    if (endpoint !== undefined) {
      throw new AiError('validation', `${endpoint.id} has its own endpoint: ${endpoint.endpoint}`);
    }
    throw new AiError('validation', 'Unknown capability or capability version');
  }

  list(): CapabilitySummary[] {
    const invocable = [...this.definitions.values()].map(
      ({ id, version, status, description, operation, supportsStructuredOutput }) => ({
        id,
        version,
        status,
        description,
        operation,
        supportsStructuredOutput,
        supportsRedaction: operation === 'chat',
      }),
    );
    const endpoints = [...this.endpoints.values()].map((e) => ({
      ...e,
      supportsStructuredOutput: false,
      supportsRedaction: false,
    }));
    return [...invocable, ...endpoints].sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version);
  }
}
