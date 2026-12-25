import { describe, expect, it } from 'vitest';
import {
  type AiError,
  DEFAULT_REDACTION_ENTITIES,
  DEFAULT_REDACTION_POLICY,
  type RedactionPolicy,
  redactionRequestSchema,
} from '../../../ai/contracts/index.js';
import { BUILT_IN_CAPABILITIES } from '../capability-registry.js';
import { resolveRedaction } from './settings.js';

const chat = BUILT_IN_CAPABILITIES.find((c) => c.id === 'text.generate')!;
const embed = BUILT_IN_CAPABILITIES.find((c) => c.id === 'text.embed')!;
const policy = (over: Partial<RedactionPolicy> = {}): RedactionPolicy => ({ ...DEFAULT_REDACTION_POLICY, ...over });
const req = (raw: unknown) => redactionRequestSchema.parse(raw);
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as AiError).code;
  }
  return 'none';
};

describe('resolveRedaction', () => {
  it('does nothing without a request switch unless the policy requires it', () => {
    expect(resolveRedaction(policy(), undefined, chat)).toBeUndefined();
    expect(resolveRedaction(policy({ mode: 'allowed' }), undefined, chat)).toBeUndefined();
    expect(resolveRedaction(policy({ mode: 'required' }), undefined, chat)).toMatchObject({
      entities: DEFAULT_REDACTION_ENTITIES,
      language: 'en',
      documentMode: 'text',
      restore: false,
    });
  });

  it('refuses redaction when the policy is off, and turning it off when required', () => {
    expect(code(() => resolveRedaction(policy(), req({}), chat))).toBe('policy_denied');
    expect(code(() => resolveRedaction(policy({ mode: 'required' }), req({ enabled: false }), chat))).toBe(
      'policy_denied',
    );
    expect(resolveRedaction(policy({ mode: 'allowed' }), req({ enabled: false }), chat)).toBeUndefined();
  });

  it('lets a request narrow the entity set but not widen it, and not narrow a required policy', () => {
    const allowed = policy({ mode: 'allowed', entities: ['EMAIL', 'PERSON'] });
    expect(resolveRedaction(allowed, req({ entities: ['EMAIL'] }), chat)?.entities).toEqual(['EMAIL']);
    expect(code(() => resolveRedaction(allowed, req({ entities: ['IBAN'] }), chat))).toBe('policy_denied');
    expect(code(() => resolveRedaction(policy({ mode: 'required' }), req({ entities: ['EMAIL'] }), chat))).toBe(
      'policy_denied',
    );
  });

  it('includes custom patterns as CUSTOM_ types', () => {
    const p = policy({ mode: 'allowed', customPatterns: [{ name: 'APP_REF', pattern: 'APP-\\d{6}', score: 0.9 }] });
    const all = resolveRedaction(p, req({}), chat)!;
    expect(all.entities).toContain('CUSTOM_APP_REF');
    expect(all.customPatterns).toHaveLength(1);
    const narrowed = resolveRedaction(p, req({ entities: ['EMAIL'] }), chat)!;
    expect(narrowed.customPatterns).toEqual([]);
  });

  it('applies document modes from the policy', () => {
    expect(code(() => resolveRedaction(policy({ mode: 'allowed' }), req({ documentMode: 'image' }), chat))).toBe(
      'policy_denied',
    );
    const both = policy({ mode: 'allowed', documentModes: ['text', 'image'] });
    expect(resolveRedaction(both, req({ documentMode: 'image', restore: true, language: 'de' }), chat)).toMatchObject({
      documentMode: 'image',
      restore: true,
      language: 'de',
    });
  });

  it('is not available for embeddings', () => {
    expect(code(() => resolveRedaction(policy({ mode: 'allowed' }), req({}), embed))).toBe('redaction_unsupported');
  });
});
