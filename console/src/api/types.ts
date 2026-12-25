// Response and request shapes of the platform's public /v1 API, mirrored from the controllers in
// src/. The console only reads these; the API remains the source of truth and validates every
// request. Keep in sync with docs/*.md when a contract changes.

export const PLATFORM_ACTIONS = [
  'ai:invoke',
  'credentials:read',
  'credentials:manage',
  'models:read',
  'models:manage',
  'prompts:read',
  'prompts:manage',
  'usage:read',
  'billing:manage',
  'audit:read',
  'documents:read',
  'documents:write',
  'jobs:read',
  'jobs:manage',
  'customers:manage',
] as const;
export type PlatformAction = (typeof PLATFORM_ACTIONS)[number];

// Mirrors ID_PATTERN in src/tenancy: opaque IDs chosen by the operator or product.
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const PROMPT_NAME_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
export const VARIABLE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export interface ResourceScope {
  readonly type: string;
  readonly id: string;
}

export interface ContextResponse {
  readonly apiKeyId: string;
  readonly productTenantId: string;
  readonly customerTenantId: string | null;
  readonly resourceScope: ResourceScope | null;
  readonly actorId: string | null;
  readonly scopes: readonly PlatformAction[];
  readonly environment: string;
}

// ---- capabilities and models ----------------------------------------------------------------

export interface CapabilitySummary {
  readonly id: string;
  readonly version: number;
  readonly status: 'ga' | 'beta' | 'deprecated';
  readonly description: string;
  // chat and embedding are invoked through /ai/invoke; the others have their own endpoint.
  readonly operation: 'chat' | 'embedding' | 'search' | 'fetch' | 'answer';
  readonly endpoint?: string;
  readonly supportsStructuredOutput: boolean;
}

export interface ModelSummary {
  readonly id: string;
  readonly provider: string;
  readonly capabilities: readonly string[];
  readonly status: string;
  readonly limits: { readonly embeddingDimensions?: number; readonly contextTokens?: number };
  // Request parameters the model rejects (a request that sets one fails with ai_validation).
  readonly unsupportedParameters: readonly string[];
  // Reasoning efforts the model accepts in input.reasoning (ADR 0028); empty when it accepts none.
  readonly reasoningEfforts: readonly ReasoningEffort[];
  // Set when the provider documents the model as unavailable under zero data retention (ADR 0027).
  readonly zeroRetentionExcluded: { readonly source: string; readonly verifiedOn: string } | null;
  readonly defaultFor: readonly string[];
}

export const REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

// ---- PII redaction (ADR 0029), mirrored from src/ai/contracts/redaction.ts --------------------

export const REDACTION_ENTITY_TYPES = [
  'PERSON',
  'LOCATION',
  'ORGANIZATION',
  'NATIONALITY',
  'DATE_TIME',
  'EMAIL',
  'PHONE',
  'PAYMENT_CARD',
  'IBAN',
  'BANK_ACCOUNT',
  'IP_ADDRESS',
  'URL',
  'CRYPTO_WALLET',
  'NATIONAL_ID',
  'PASSPORT_NUMBER',
  'DRIVER_LICENSE',
  'TAX_ID',
  'MEDICAL_ID',
  'PASSPORT_MRZ',
  'DOCUMENT_NUMBER',
] as const;
export type RedactionEntityType = (typeof REDACTION_ENTITY_TYPES)[number];
// Used when neither the policy nor the request names entities.
export const DEFAULT_REDACTION_ENTITIES: readonly RedactionEntityType[] = REDACTION_ENTITY_TYPES.filter(
  (t) => t !== 'ORGANIZATION' && t !== 'DATE_TIME' && t !== 'URL',
);
export const REDACTION_LANGUAGES = ['en', 'de'] as const;
export type RedactionLanguage = (typeof REDACTION_LANGUAGES)[number];
export const REDACTION_DOCUMENT_MODES = ['text', 'image'] as const;
export type RedactionDocumentMode = (typeof REDACTION_DOCUMENT_MODES)[number];
export const REDACTION_POLICY_MODES = ['off', 'allowed', 'required'] as const;
export type RedactionPolicyMode = (typeof REDACTION_POLICY_MODES)[number];
export const CUSTOM_PATTERN_NAME = /^[A-Z][A-Z0-9_]{0,31}$/;

export interface CustomPattern {
  readonly name: string;
  readonly pattern: string;
  readonly score: number;
}

export interface RedactionPolicy {
  readonly mode: RedactionPolicyMode;
  // null = DEFAULT_REDACTION_ENTITIES.
  readonly entities: readonly RedactionEntityType[] | null;
  readonly language: RedactionLanguage;
  // Document modes requests may use; the first is the default.
  readonly documentModes: readonly RedactionDocumentMode[];
  readonly customPatterns: readonly CustomPattern[];
}

export const DEFAULT_REDACTION_POLICY: RedactionPolicy = {
  mode: 'off',
  entities: null,
  language: 'en',
  documentModes: ['text'],
  customPatterns: [],
};

export interface RedactionRequest {
  readonly enabled: boolean;
  readonly entities?: readonly string[];
  readonly language?: RedactionLanguage;
  readonly documentMode?: RedactionDocumentMode;
  readonly restore: boolean;
}

// What a response reports: counts by type, never values.
export interface RedactionSummary {
  readonly applied: true;
  readonly engine: 'full' | 'rules';
  readonly language: RedactionLanguage;
  readonly documentMode?: RedactionDocumentMode;
  readonly entities: Readonly<Record<string, number>>;
  readonly restored?: number;
  readonly unresolved?: number;
}

export type CredentialFallback = 'none' | 'product';

export interface ModelPolicy {
  readonly allowedModels: readonly string[] | null;
  readonly defaultModels: Readonly<Record<string, string>>;
  readonly fallbackModels: Readonly<Record<string, readonly string[]>>;
  readonly credentialFallback: CredentialFallback | null;
  // Providers the fallback covers; null = all.
  readonly fallbackProviders: readonly ByokProvider[] | null;
  // Product policy only: accept requests marked dataClass 'personal' (ADR 0027).
  readonly personalDataMode: boolean;
  // Product policy only: PII redaction before the gateway (ADR 0029). A customer policy must
  // carry DEFAULT_REDACTION_POLICY (customers inherit the product's).
  readonly redaction: RedactionPolicy;
}

export interface ModelPolicyView {
  readonly level: 'product' | 'customer';
  readonly policy: ModelPolicy | null;
  readonly updatedAt: string | null;
  readonly effective: {
    readonly allowedModels: readonly string[];
    readonly defaults: Readonly<Record<string, { readonly modelId: string; readonly source: string }>>;
    readonly fallbacks: Readonly<Record<string, readonly string[]>>;
    readonly credentialFallback: CredentialFallback;
    readonly fallbackProviders: readonly ByokProvider[];
    // Customers inherit both from the product policy.
    readonly personalDataMode: boolean;
    readonly redaction: RedactionPolicy;
  };
  readonly catalogVersion: string;
}

// ---- credentials -----------------------------------------------------------------------------

export const BYOK_PROVIDERS = ['openai', 'anthropic', 'google', 'mistral', 'brave', 'tavily'] as const;
// Web search providers (ADR 0032): they have no models.
export const SEARCH_PROVIDERS = ['brave', 'tavily'] as const;
export type SearchProvider = (typeof SEARCH_PROVIDERS)[number];
export type ByokProvider = (typeof BYOK_PROVIDERS)[number];
export type CredentialStatus = 'provisioning' | 'active' | 'disabled' | 'invalid' | 'failed' | 'deleting';

export interface Credential {
  readonly id: string;
  readonly provider: string;
  readonly mode: 'customer_byok' | 'platform_managed';
  readonly status: CredentialStatus;
  readonly keyHint: string | null;
  readonly defaultModel: string | null;
  readonly customerTenantId: string | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rotatedAt: string | null;
  // When the owner confirmed zero data retention on the provider account (ADR 0027); rotation
  // clears it.
  readonly zeroRetentionAttestedAt: string | null;
}

// ---- inference -------------------------------------------------------------------------------

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

// Content parts (ADR 0026): inline base64 only, never a URL or a data: prefix.
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const DOCUMENT_MEDIA_TYPES = ['application/pdf'] as const;
export const MAX_BINARY_PARTS = 10;
export type ContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: (typeof IMAGE_MEDIA_TYPES)[number]; readonly data: string }
  | { readonly type: 'document'; readonly mediaType: (typeof DOCUMENT_MEDIA_TYPES)[number]; readonly data: string };

// A message in a text.generate request: text, or a list of parts.
export interface RequestMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string | readonly ContentPart[];
}

export type ResponseFormat =
  | { readonly type: 'text' }
  | { readonly type: 'json_schema'; readonly name: string; readonly schema: Record<string, unknown> };

export interface AIRequest {
  readonly capability: string;
  readonly capabilityVersion?: number;
  readonly model?: string;
  readonly input?: unknown;
  readonly prompt?: { readonly name: string; readonly version: number; readonly variables: Record<string, string> };
  readonly responseFormat?: ResponseFormat;
  readonly dataClass?: 'personal';
  readonly redaction?: RedactionRequest;
  readonly timeoutMs?: number;
  readonly idempotencyKey?: string;
  readonly metadata?: Record<string, string>;
}

export interface AIUsage {
  readonly source: 'provider_reported' | 'gateway_reported' | 'platform_estimate' | 'unavailable';
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
}

export type AIOutput =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'json'; readonly value: unknown }
  | { readonly type: 'embeddings'; readonly dimensions: number; readonly vectors: readonly (readonly number[])[] };

export interface ProviderAttemptSummary {
  readonly attemptNumber: number;
  readonly modelId: string;
  readonly outcome: string;
  readonly durationMs: number;
  readonly usage: AIUsage;
  readonly providerRequestId?: string;
}

export interface AIResponse {
  readonly requestId: string;
  readonly correlationId: string;
  readonly capability: { readonly id: string; readonly version: number };
  readonly model: { readonly id: string; readonly provider: string };
  readonly prompt?: { readonly name: string; readonly version: number };
  readonly output: AIOutput;
  readonly finishReason?: 'stop' | 'length' | 'other';
  // True when the output hit the output token cap and is incomplete.
  readonly truncated: boolean;
  readonly usage: AIUsage;
  readonly attempts: readonly ProviderAttemptSummary[];
  readonly redaction?: RedactionSummary;
}

// POST /v1/playground/stream events (ADR 0023): one start, deltas, then done or error.
export type StreamEvent =
  | {
      readonly type: 'start';
      readonly requestId: string;
      readonly correlationId: string;
      readonly capability: { readonly id: string; readonly version: number };
      readonly model: { readonly id: string; readonly provider: string };
      readonly prompt?: { readonly name: string; readonly version: number };
    }
  | { readonly type: 'delta'; readonly text: string }
  | {
      readonly type: 'done';
      readonly usage: AIUsage;
      readonly attempts: readonly ProviderAttemptSummary[];
      readonly redaction?: RedactionSummary;
    }
  | {
      readonly type: 'error';
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly retryable: boolean;
        readonly correlationId: string;
      };
    };

// ---- prompts ---------------------------------------------------------------------------------

export interface PromptVariable {
  readonly name: string;
  readonly required: boolean;
  readonly maxLength: number;
  readonly description?: string;
}

export interface PromptVersion {
  readonly name: string;
  readonly version: number;
  readonly capability: string;
  readonly description: string | null;
  readonly status: 'draft' | 'active' | 'retired';
  readonly messages: readonly ChatMessage[];
  readonly variables: readonly PromptVariable[];
  readonly outputSchema: Record<string, unknown> | null;
  readonly contentHash: string;
  readonly customerTenantId: string | null;
  readonly createdAt: string;
  readonly activatedAt: string | null;
  readonly retiredAt: string | null;
}

export interface PromptVersionInput {
  readonly name: string;
  readonly capability: string;
  readonly description?: string;
  readonly messages: readonly ChatMessage[];
  readonly variables: readonly PromptVariable[];
  readonly outputSchema?: Record<string, unknown>;
  readonly activate: boolean;
}

// ---- retrieval -------------------------------------------------------------------------------

export interface RetrievalDocument {
  readonly documentId: string;
  readonly version: string;
  readonly status: 'processing' | 'ready' | 'failed';
  readonly chunkCount: number | null;
  readonly contentChars: number | null;
  readonly contentHash: string | null;
  readonly embeddingModel: string | null;
  readonly chunkerVersion: string | null;
  readonly stale: boolean;
  readonly errorCode: string | null;
  readonly jobId: string | null;
  readonly updatedAt: string;
}

export interface IngestRequest {
  readonly documentId: string;
  readonly version: string;
  readonly content:
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'file'; readonly mediaType: string; readonly base64: string };
}

export interface IngestResponse {
  readonly documentId: string;
  readonly version: string;
  readonly status: string;
  readonly skipped: boolean;
  readonly jobId: string | null;
}

export interface Citation {
  readonly ref: number;
  readonly documentId: string;
  readonly version: string;
  readonly chunkIndex: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly score: number;
  readonly text: string;
}

export interface QueryResponse {
  readonly embeddingModel: string;
  readonly chunks: readonly Citation[];
}

export interface AnswerResponse {
  readonly answer: string | null;
  readonly model: string | null;
  readonly citations: readonly Citation[];
  readonly usedRefs: readonly number[];
}

// ---- web (ADR 0032) ----------------------------------------------------------------------------

export const SEARCH_FRESHNESS = ['day', 'week', 'month', 'year'] as const;
export type SearchFreshness = (typeof SEARCH_FRESHNESS)[number];

export interface WebSearchFilters {
  readonly includeDomains?: readonly string[];
  readonly excludeDomains?: readonly string[];
  readonly language?: string;
  readonly region?: string;
  readonly freshness?: SearchFreshness;
  readonly provider?: SearchProvider;
}

export interface WebSearchRequest extends WebSearchFilters {
  readonly query: string;
  readonly maxResults?: number;
}

export interface WebSearchResponse {
  readonly provider: SearchProvider;
  readonly results: readonly {
    readonly url: string;
    readonly title: string;
    readonly snippet: string;
    readonly publishedDate: string | null;
  }[];
  // Filters the provider could not apply.
  readonly ignoredOptions: readonly string[];
}

export interface WebFetchRequest {
  readonly urls: readonly string[];
  readonly format?: 'markdown' | 'text';
  readonly includeLinks?: boolean;
  readonly maxTextChars?: number;
  readonly timeoutMs?: number;
}

export interface WebPage {
  readonly url: string;
  // "ok", or why the page could not be read. New outcomes may be added.
  readonly outcome: string;
  readonly finalUrl: string | null;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly fetchedAt: string;
  readonly title: string | null;
  readonly text: string | null;
  readonly truncated: boolean;
  readonly sha256: string | null;
  readonly links: readonly { readonly url: string; readonly text: string }[];
  readonly linksTruncated: boolean;
}

export interface WebFetchResponse {
  readonly pages: readonly WebPage[];
}

export interface WebAnswerRequest extends WebSearchFilters {
  readonly question: string;
  readonly searchQuery?: string;
  readonly maxSources?: number;
  readonly model?: string;
}

export interface WebAnswerResponse {
  readonly answer: string | null;
  readonly model: string | null;
  readonly citations: readonly {
    readonly ref: number;
    readonly url: string;
    readonly title: string | null;
    readonly quote: string;
  }[];
  readonly sources: readonly { readonly url: string; readonly title: string | null; readonly outcome: string }[];
}

// ---- jobs ------------------------------------------------------------------------------------

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface Job {
  readonly id: string;
  readonly type: string;
  readonly status: JobStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly errorCode: string | null;
  readonly result: unknown;
  readonly cancelRequested: boolean;
  readonly payloadBytes: number;
  readonly correlationId: string | null;
  readonly customerTenantId: string | null;
  readonly resourceScope: ResourceScope | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

// ---- usage, quotas, billing, audit -----------------------------------------------------------

export const GROUP_BY = [
  'capability',
  'model',
  'provider',
  'credentialMode',
  'payer',
  'billingPeriod',
  'customer',
  'status',
] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export interface UsageSummaryRow {
  readonly group: Readonly<Partial<Record<GroupBy, string | null>>>;
  readonly requests: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly attempts: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly attemptsWithoutUsage: number;
}

export interface UsageSummary {
  readonly from: string;
  readonly to: string;
  readonly groupBy: readonly GroupBy[];
  readonly rows: readonly UsageSummaryRow[];
  readonly requestsWithoutUsage: number;
}

export interface LedgerRequest {
  readonly id: string;
  readonly correlationId: string;
  readonly status: 'in_progress' | 'succeeded' | 'failed';
  readonly errorCode: string | null;
  readonly capability: { readonly id: string; readonly version: number };
  readonly prompt: { readonly name: string; readonly version: number | null } | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly credentialMode: string | null;
  readonly payer: string | null;
  readonly customerTenantId: string | null;
  readonly resourceScope: ResourceScope | null;
  readonly actorId: string | null;
  readonly attemptCount: number;
  readonly usage: AIUsage;
  readonly cost: { readonly micros: number; readonly currency: string; readonly source: string } | null;
  readonly latencyMs: number | null;
  // The caller marked the request as containing personal data (ADR 0027).
  readonly personalData: boolean;
  // Counts by entity type when PII was redacted before the gateway (ADR 0029).
  readonly redaction: { readonly entities: Readonly<Record<string, number>> } | null;
  // What a web capability did, such as { searches: 1, results: 8 }; null for model calls (ADR 0032).
  readonly units: Readonly<Record<string, number>> | null;
  readonly billingPeriod: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
}

export interface LedgerAttempt {
  readonly attemptNumber: number;
  readonly model: string;
  readonly provider: string;
  readonly outcome: string;
  readonly durationMs: number;
  readonly usage: AIUsage;
  readonly providerRequestId: string | null;
  readonly startedAt: string;
}

export interface LedgerRequestDetail extends LedgerRequest {
  readonly attempts: readonly LedgerAttempt[];
}

export type QuotaWindow = 'day' | 'month';

export interface QuotaStatus {
  readonly window: QuotaWindow;
  readonly level: 'product' | 'customer';
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly maxRequests: number | null;
  readonly maxTokens: number | null;
  readonly maxConcurrent: number | null;
  readonly requests: number;
  readonly tokens: number;
  // Requests running now at this level (live concurrency leases, shared by every instance).
  readonly concurrent: number;
}

export interface QuotaLimits {
  readonly maxRequests: number | null;
  readonly maxTokens: number | null;
  readonly maxConcurrent: number | null;
}

export const PAYERS = ['provider_direct', 'product_tenant', 'customer_tenant', 'platform'] as const;
export type Payer = (typeof PAYERS)[number];

export interface BillingPolicy {
  readonly byokPayer: Payer | null;
  readonly platformManagedPayer: Payer | null;
}

export interface BillingPolicyView {
  readonly level: 'product' | 'customer';
  readonly policy: BillingPolicy | null;
  readonly defaults: { readonly customer_byok: Payer; readonly platform_managed: Payer };
}

export interface AuditEvent {
  readonly id: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly outcome: string;
  readonly actorId: string | null;
  readonly apiKeyId: string | null;
  readonly correlationId: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

export interface HealthResponse {
  readonly status: string;
  readonly checks?: Readonly<Record<string, string>>;
}
