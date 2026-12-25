import { type z } from 'zod';
import { type PlatformAction } from '../../common/tenancy-primitives.js';
import { type ModelCapability } from './models.js';

export type CapabilityOperation = 'chat' | 'embedding';
export type CapabilityStatus = 'ga' | 'beta' | 'deprecated';

// A versioned, product-agnostic capability ("text.generate" v1). Breaking changes to the input
// or output contract ship as a new version; the old one is marked deprecated (docs/ai-contracts.md).
export interface CapabilityDefinition<TInput = unknown> {
  readonly id: string;
  readonly version: number;
  readonly status: CapabilityStatus;
  readonly description: string;
  readonly operation: CapabilityOperation;
  readonly requiredScope: PlatformAction;
  // What the selected model must support to serve this capability.
  readonly requiredModelCapability: ModelCapability;
  readonly supportsStructuredOutput: boolean;
  readonly inputSchema: z.ZodType<TInput>;
  readonly maxTimeoutMs: number;
  // Guardrail: total characters of text input (messages or texts) after prompt rendering.
  readonly maxInputChars: number;
  readonly defaultTimeoutMs: number;
}

// A capability served by its own endpoint instead of /v1/ai/invoke (web search, page fetching and
// web answers, ADR 0032). Listed for discovery; it runs no model itself.
export interface EndpointCapability {
  readonly id: string;
  readonly version: number;
  readonly status: CapabilityStatus;
  readonly description: string;
  readonly operation: EndpointOperation;
  readonly endpoint: string;
}
export type EndpointOperation = 'search' | 'fetch' | 'answer';

// Public discovery view (GET /v1/capabilities): no schemas or internal settings.
export interface CapabilitySummary {
  readonly id: string;
  readonly version: number;
  readonly status: CapabilityStatus;
  readonly description: string;
  readonly operation: CapabilityOperation | EndpointOperation;
  // Set when the capability has its own endpoint; otherwise call /v1/ai/invoke.
  readonly endpoint?: string;
  readonly supportsStructuredOutput: boolean;
  // PII redaction before the gateway can be requested (ADR 0029): chat capabilities only.
  readonly supportsRedaction: boolean;
}
