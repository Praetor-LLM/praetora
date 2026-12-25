import { describe, expect, it } from 'vitest';
import { type AIModel } from '../ai/contracts/index.js';
import { CATALOG_VERSION, ModelCatalog, PLATFORM_DEFAULTS, PLATFORM_MODELS } from './model-catalog.js';

const model = (over: Partial<AIModel>): AIModel => ({
  id: 'openai/m',
  provider: 'openai',
  capabilities: ['chat'],
  status: 'active',
  limits: {},
  ...over,
});

describe('ModelCatalog', () => {
  it('ships a valid, versioned platform catalog whose defaults support their capability', () => {
    const catalog = new ModelCatalog();
    expect(catalog.version).toBe(CATALOG_VERSION);
    expect(catalog.list()).toHaveLength(PLATFORM_MODELS.length);
    for (const [capability, id] of Object.entries(PLATFORM_DEFAULTS)) {
      expect(catalog.get(id)?.capabilities).toContain(capability);
    }
    expect(catalog.get('openai/text-embedding-3-small')?.limits.embeddingDimensions).toBe(1536);
  });

  it('records that Claude models reject a custom temperature', () => {
    const catalog = new ModelCatalog();
    for (const id of ['anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']) {
      expect(catalog.get(id)?.unsupportedParameters).toEqual(['temperature']);
    }
    expect(catalog.get('openai/gpt-4o-mini')?.unsupportedParameters).toBeUndefined();
  });

  it('lists structured_output for the Claude chat models', () => {
    const catalog = new ModelCatalog();
    for (const id of ['anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']) {
      expect(catalog.get(id)?.capabilities).toEqual(expect.arrayContaining(['chat', 'structured_output']));
    }
  });

  it('excludes no catalog model from zero data retention: it is attested per credential (ADR 0027)', () => {
    for (const model of new ModelCatalog().list()) {
      expect(model.zeroRetentionExcluded, model.id).toBeUndefined();
    }
  });

  it('hides disabled models from listing but keeps them addressable for clear errors', () => {
    const catalog = new ModelCatalog([model({}), model({ id: 'openai/old', status: 'disabled' })], {
      chat: 'openai/m',
    });
    expect(catalog.list().map((m) => m.id)).toEqual(['openai/m']);
    expect(catalog.get('openai/old')?.status).toBe('disabled');
  });

  it.each([
    ['an invalid ID', [model({ id: '@openai-prod/gpt' })], {}],
    ['a provider mismatch', [model({ id: 'anthropic/m' })], {}],
    ['duplicates', [model({}), model({})], {}],
    ['a default that does not exist', [model({})], { chat: 'openai/missing' }],
    ['a default lacking the capability', [model({})], { embeddings: 'openai/m' }],
    ['a disabled default', [model({ status: 'disabled' })], { chat: 'openai/m' }],
  ] as const)('rejects %s', (_name, models, defaults) => {
    expect(() => new ModelCatalog(models, defaults)).toThrow();
  });
});
