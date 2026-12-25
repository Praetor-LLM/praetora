import { type OwnerScope } from '../../common/tenancy-primitives.js';

// Platform model identifier: "<provider>/<model>", e.g. "openai/gpt-4o-mini". Provider-neutral;
// adapters translate it (Portkey's "@provider-slug/model" form never appears outside the adapter).
export const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type ModelCapability = 'chat' | 'embeddings' | 'structured_output' | 'image_input' | 'document_input';

// Optional request parameters a model may reject. Recorded per model so the platform refuses the
// request early (ai_validation naming the parameter) instead of forwarding it to a 400.
export const MODEL_PARAMETERS = ['temperature'] as const;

// Provider-neutral reasoning (thinking) effort levels (ADR 0028).
export const REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export type ModelParameter = (typeof MODEL_PARAMETERS)[number];

export interface AIModel {
  readonly id: string;
  readonly provider: string;
  readonly capabilities: readonly ModelCapability[];
  readonly status: 'active' | 'deprecated' | 'disabled';
  // Parameters the provider rejects for this model. Absent: every supported parameter is accepted.
  readonly unsupportedParameters?: readonly ModelParameter[];
  // Reasoning efforts the model accepts. Absent: the model takes no reasoning option and a request
  // that sets one is refused (ADR 0028).
  readonly reasoningEfforts?: readonly ReasoningEffort[];
  // Set only for a model the provider documents as not coverable by zero data retention even on an
  // approved account (ADR 0027). Absent for every other model: whether zero retention is enabled
  // is a property of the provider account, attested on the credential.
  readonly zeroRetentionExcluded?: { readonly source: string; readonly verifiedOn: string };
  readonly limits: {
    readonly contextTokens?: number;
    readonly maxOutputTokens?: number;
    readonly embeddingDimensions?: number;
  };
}

// Who holds the provider credential (ADR 0006). Payer is decided separately by billing policy.
export type CredentialMode = 'customer_byok' | 'platform_managed';

// Reference to a provider credential. `gatewayReference` is an opaque value only the active
// gateway adapter interprets (e.g. a provider slug). It is never a secret.
export interface AICredentialRef {
  readonly credentialId: string;
  readonly mode: CredentialMode;
  readonly owner: OwnerScope;
  readonly gatewayReference: string;
  // When the key was last rotated, if ever. Rotation is not atomic for in-flight requests, so an
  // invalid_credential shortly after a rotation is retried once before the credential is marked
  // invalid.
  readonly rotatedAt?: Date;
}

// What a request resolves to before invocation: the model and the credential to use.
// Produced by the ModelRouter from trusted context and policy, never from input.
export interface GatewayRoute {
  readonly model: AIModel;
  readonly credential: AICredentialRef;
}
