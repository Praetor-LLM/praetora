import {
  type AIOutput,
  type AIUsage,
  type CapabilityOperation,
  type FinishReason,
  type GatewayRoute,
  type ResponseFormat,
  type TextEmbedInput,
  type TextGenerateInput,
} from '../ai/contracts/index.js';

// Minimal, non-sensitive metadata an adapter may forward to the gateway for correlation
// (ADR 0005 §7). Built only from the trusted RequestContext; no prompts, names or emails.
export interface GatewayRequestMetadata {
  readonly requestId: string;
  readonly correlationId: string;
  readonly productTenantId: string;
  readonly customerTenantId: string | null;
  readonly capability: string;
  readonly environment: string;
}

export type GatewayInput =
  | { readonly operation: Extract<CapabilityOperation, 'chat'>; readonly input: TextGenerateInput }
  | { readonly operation: Extract<CapabilityOperation, 'embedding'>; readonly input: TextEmbedInput };

export interface GatewayInvocation {
  readonly route: GatewayRoute;
  readonly request: GatewayInput;
  readonly responseFormat: ResponseFormat | undefined;
  readonly attemptNumber: number;
  readonly metadata: GatewayRequestMetadata;
}

export interface GatewayResult {
  readonly output: AIOutput;
  readonly usage: AIUsage;
  readonly providerRequestId?: string;
  // Normalized stop reason, when the provider reported one.
  readonly finishReason?: FinishReason;
}

// Streamed chat output (ADR 0023): zero or more deltas, then exactly one `end` with usage.
export type GatewayStreamChunk =
  | { readonly type: 'delta'; readonly text: string }
  | { readonly type: 'end'; readonly usage: AIUsage; readonly providerRequestId?: string };

// Port implemented by gateway adapters (Portkey, LiteLLM, and the fake for tests). Contract:
// - Resolve or throw an AiError; never let vendor types, headers, bodies or secrets escape.
// - Honour `signal`: stop work and reject promptly once it aborts.
// - Return normalized usage (normalizeUsage); never invent counts.
// - Treat route.credential.gatewayReference as opaque and never log it with secrets.
// The shared contract suite (test/support/gateway-adapter-contract.ts) checks these rules.
export interface GatewayAdapter {
  readonly id: string;
  invoke(invocation: GatewayInvocation, signal: AbortSignal): Promise<GatewayResult>;
  // Chat without structured output only. Connection and status failures reject before the first
  // chunk, so the caller can still retry or fall back; later failures throw an AiError from the
  // iterator. Output is passed through as it arrives, never buffered.
  stream?(invocation: GatewayInvocation, signal: AbortSignal): AsyncIterable<GatewayStreamChunk>;
}

export const GATEWAY_ADAPTER = Symbol('GATEWAY_ADAPTER');
