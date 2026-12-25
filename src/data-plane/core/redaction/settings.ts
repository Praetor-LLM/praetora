import {
  AiError,
  type CapabilityDefinition,
  DEFAULT_REDACTION_ENTITIES,
  type RedactionPolicy,
  type RedactionRequest,
} from '../../../ai/contracts/index.js';
import { type RedactionSettings } from './redactor.js';

// Combines the product's redaction policy with the request's switch (ADR 0029). Returns undefined
// when the request is not redacted.
export function resolveRedaction(
  policy: RedactionPolicy,
  request: RedactionRequest | undefined,
  capability: CapabilityDefinition,
): RedactionSettings | undefined {
  if (request === undefined && policy.mode !== 'required') return undefined;
  if (request !== undefined && !request.enabled) {
    if (policy.mode === 'required') {
      throw new AiError('policy_denied', 'This product requires PII redaction; it cannot be turned off per request');
    }
    return undefined;
  }
  if (policy.mode === 'off') {
    throw new AiError('policy_denied', 'PII redaction is not enabled for this product');
  }
  if (capability.operation !== 'chat') {
    throw new AiError('redaction_unsupported', `PII redaction is not available for ${capability.id}`);
  }
  const custom = policy.customPatterns.map((p) => `CUSTOM_${p.name}`);
  const allowed = [...(policy.entities ?? DEFAULT_REDACTION_ENTITIES), ...custom];
  let entities = allowed;
  if (request?.entities !== undefined) {
    if (policy.mode === 'required') {
      throw new AiError(
        'policy_denied',
        'This product requires its full redaction policy; entities cannot be narrowed',
      );
    }
    const outside = request.entities.filter((e) => !allowed.includes(e));
    if (outside.length > 0) {
      throw new AiError(
        'policy_denied',
        `Entity types not enabled by the redaction policy: ${[...new Set(outside)].sort().join(', ')}`,
      );
    }
    entities = [...new Set(request.entities)];
  }
  const documentMode = request?.documentMode ?? policy.documentModes[0]!;
  if (!policy.documentModes.includes(documentMode)) {
    throw new AiError('policy_denied', `The redaction policy does not allow document mode "${documentMode}"`);
  }
  return {
    entities,
    language: request?.language ?? policy.language,
    documentMode,
    customPatterns: policy.customPatterns.filter((p) => entities.includes(`CUSTOM_${p.name}`)),
    restore: request?.restore ?? false,
  };
}
