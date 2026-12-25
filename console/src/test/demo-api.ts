import { type Api, ApiError, type HttpMethod, invalidClaims, type TenantClaims } from '../api/client';
import {
  type AIRequest,
  type AIResponse,
  type AuditEvent,
  BYOK_PROVIDERS,
  type BillingPolicy,
  type ChatMessage,
  type Citation,
  DEFAULT_REDACTION_ENTITIES,
  DEFAULT_REDACTION_POLICY,
  type ContextResponse,
  type Credential,
  type GroupBy,
  GROUP_BY,
  type Job,
  type LedgerAttempt,
  type LedgerRequest,
  type ModelPolicy,
  type PlatformAction,
  PLATFORM_ACTIONS,
  type PromptVersion,
  type PromptVersionInput,
  type QuotaLimits,
  type QuotaWindow,
  REASONING_EFFORTS,
  REDACTION_DOCUMENT_MODES,
  REDACTION_ENTITY_TYPES,
  REDACTION_LANGUAGES,
  REDACTION_POLICY_MODES,
  type RedactionPolicy,
  type RedactionSummary,
  type RequestMessage,
  type ResourceScope,
  type RetrievalDocument,
  type StreamEvent,
  type WebAnswerRequest,
  type WebFetchRequest,
  type WebPage,
  type WebSearchRequest,
  type WebSearchResponse,
  type UsageSummaryRow,
} from '../api/types';

// In-memory fake of the tenant /v1 API, for console tests only (not bundled into the app). It implements the same contract with
// generated sample data and applies the same gates the platform does, so the role-based UI can
// be explored without a backend: tenant claims are validated against the demo product's
// customers and the persona's allowances, every route checks its scope, and tenant-owned
// records are filtered by the caller's exact owner scope. It never talks to the network and
// keeps nothing after the tab closes.

export interface DemoPersona {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly scopes: readonly PlatformAction[];
  readonly allowedCustomerTenantIds: readonly string[] | null;
  readonly defaultClaims: TenantClaims;
}

const ALL = PLATFORM_ACTIONS;

export const DEMO_PERSONAS: readonly DemoPersona[] = [
  {
    id: 'product-admin',
    label: 'Product admin',
    description: 'Full product-level key: every scope, any customer.',
    scopes: ALL,
    allowedCustomerTenantIds: null,
    defaultClaims: {},
  },
  {
    id: 'customer-admin',
    label: 'Customer admin',
    description: 'Key limited to customer "acme": manages its credentials, prompts, policy and documents.',
    scopes: ALL.filter((s) => s !== 'billing:manage'),
    allowedCustomerTenantIds: ['acme', 'acme-emea'],
    defaultClaims: { customerTenantId: 'acme' },
  },
  {
    id: 'developer',
    label: 'Developer',
    description: 'Builds features: invoke, prompts, documents and jobs. No credentials or billing.',
    scopes: [
      'ai:invoke',
      'models:read',
      'prompts:read',
      'prompts:manage',
      'documents:read',
      'documents:write',
      'jobs:read',
    ],
    allowedCustomerTenantIds: null,
    defaultClaims: { customerTenantId: 'acme' },
  },
  {
    id: 'finance-audit',
    label: 'Finance & audit',
    description: 'Reads usage and the audit trail, sets quotas and billing policy.',
    scopes: ['usage:read', 'billing:manage', 'audit:read', 'credentials:read', 'models:read'],
    allowedCustomerTenantIds: null,
    defaultClaims: {},
  },
];

const PRODUCT = 'demo-product';
const ENVIRONMENT = 'demo';
const CATALOG_VERSION = '2026-12-19.2';
const DAY = 86_400_000;

interface Owner {
  readonly customerTenantId: string | null;
  readonly resourceScope: ResourceScope | null;
}

interface CatalogModel {
  readonly id: string;
  readonly provider: string;
  readonly capabilities: readonly string[];
  readonly status: string;
  readonly limits: { readonly embeddingDimensions?: number };
  readonly unsupportedParameters: readonly string[];
  readonly reasoningEfforts: readonly (typeof REASONING_EFFORTS)[number][];
  readonly zeroRetentionExcluded: { readonly source: string; readonly verifiedOn: string } | null;
}

const PLAIN = { unsupportedParameters: [], reasoningEfforts: [], zeroRetentionExcluded: null };
const CLAUDE = {
  capabilities: ['chat', 'structured_output', 'image_input', 'document_input'],
  status: 'active',
  limits: {},
  unsupportedParameters: ['temperature'],
  reasoningEfforts: REASONING_EFFORTS,
  zeroRetentionExcluded: null,
};

// Mirrors src/model-policy/model-catalog.ts (CATALOG_VERSION 2026-12-19.2).
const CATALOG: readonly CatalogModel[] = [
  {
    id: 'openai/gpt-4o-mini',
    provider: 'openai',
    capabilities: ['chat', 'structured_output', 'image_input'],
    status: 'active',
    limits: {},
    ...PLAIN,
  },
  {
    id: 'openai/gpt-4o',
    provider: 'openai',
    capabilities: ['chat', 'structured_output', 'image_input'],
    status: 'active',
    limits: {},
    ...PLAIN,
  },
  {
    id: 'openai/text-embedding-3-small',
    provider: 'openai',
    capabilities: ['embeddings'],
    status: 'active',
    limits: { embeddingDimensions: 1536 },
    ...PLAIN,
  },
  {
    id: 'openai/text-embedding-3-large',
    provider: 'openai',
    capabilities: ['embeddings'],
    status: 'active',
    limits: { embeddingDimensions: 3072 },
    ...PLAIN,
  },
  { id: 'anthropic/claude-sonnet-5-5', provider: 'anthropic', ...CLAUDE },
  { id: 'anthropic/claude-haiku-5-5', provider: 'anthropic', ...CLAUDE },
];
const PLATFORM_DEFAULTS: Record<string, string> = {
  chat: 'openai/gpt-4o-mini',
  embeddings: 'openai/text-embedding-3-small',
};

const CAPABILITIES = [
  {
    id: 'text.generate',
    version: 1,
    status: 'ga' as const,
    description: 'Generate text from chat messages, optionally as schema-validated JSON.',
    operation: 'chat' as const,
    supportsStructuredOutput: true,
  },
  {
    id: 'text.embed',
    version: 1,
    status: 'ga' as const,
    description: 'Embed texts as vectors for search and retrieval.',
    operation: 'embedding' as const,
    supportsStructuredOutput: false,
  },
  ...(
    [
      ['web.answer', 'answer', 'Answer a question from web pages, with quoted citations.'],
      ['web.fetch', 'fetch', 'Fetch public web pages and PDFs as clean text with their links.'],
      ['web.search', 'search', 'Search the web and get normalised results.'],
    ] as const
  ).map(([id, operation, description]) => ({
    id,
    version: 1,
    status: 'beta' as const,
    description,
    operation,
    endpoint: `/v1/web/${operation}`,
    supportsStructuredOutput: false,
  })),
];

// ---- deterministic randomness -----------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuid(rand: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return `sha256:${(h >>> 0).toString(16).padStart(8, '0')}${'0'.repeat(56)}`;
}

// ---- store -------------------------------------------------------------------------------------

interface DemoLedger extends LedgerRequest {
  readonly attempts: readonly LedgerAttempt[];
  readonly idempotencyKey: string | null;
}

interface DemoDoc extends RetrievalDocument {
  readonly owner: Owner;
  readonly text: string;
  readonly readyAt: number;
}

interface DemoJob extends Job {
  readonly readyAt: number;
}

interface Stored<T> {
  readonly owner: Owner;
  value: T;
}

export class DemoStore {
  readonly rand = mulberry32(20261103);
  readonly customers = new Map<string, { status: 'active' | 'suspended'; parent: string | null }>([
    ['acme', { status: 'active', parent: null }],
    ['acme-emea', { status: 'active', parent: 'acme' }],
    ['globex', { status: 'active', parent: null }],
    ['initech', { status: 'suspended', parent: null }],
  ]);
  credentials: Stored<Credential>[] = [];
  prompts: Stored<PromptVersion>[] = [];
  docs: DemoDoc[] = [];
  jobs: Stored<DemoJob>[] = [];
  ledger: DemoLedger[] = [];
  audit: Stored<AuditEvent>[] = [];
  policies = new Map<string, { policy: ModelPolicy; updatedAt: string }>();
  billing = new Map<string, BillingPolicy>();
  quotas = new Map<string, QuotaLimits>();

  constructor(readonly now: () => number = () => Date.now()) {
    this.seed();
  }

  private iso(offsetMs: number): string {
    return new Date(this.now() - offsetMs).toISOString();
  }

  private seed(): void {
    const r = this.rand;
    const product: Owner = { customerTenantId: null, resourceScope: null };
    const acme: Owner = { customerTenantId: 'acme', resourceScope: null };
    const globex: Owner = { customerTenantId: 'globex', resourceScope: null };

    const cred = (owner: Owner, provider: string, status: Credential['status'], hint: string, ageDays: number) => ({
      owner,
      value: {
        id: uuid(r),
        provider,
        mode: 'customer_byok' as const,
        status,
        keyHint: hint,
        defaultModel: provider === 'openai' ? 'openai/gpt-4o-mini' : null,
        customerTenantId: owner.customerTenantId,
        lastErrorCode: status === 'invalid' ? 'invalid_credential' : null,
        createdAt: this.iso(ageDays * DAY),
        updatedAt: this.iso((ageDays / 3) * DAY),
        rotatedAt: ageDays > 30 ? this.iso(9 * DAY) : null,
        zeroRetentionAttestedAt: provider === 'anthropic' ? this.iso(5 * DAY) : null,
      },
    });
    this.credentials = [
      cred(product, 'openai', 'active', '7f3a', 64),
      cred(product, 'anthropic', 'active', 'c2d9', 41),
      cred(acme, 'openai', 'active', '91be', 22),
      cred(acme, 'mistral', 'disabled', '0a44', 15),
      cred(globex, 'openai', 'invalid', '5e10', 12),
    ];

    const prompt = (
      owner: Owner,
      name: string,
      version: number,
      status: PromptVersion['status'],
      messages: ChatMessage[],
      variables: PromptVersion['variables'],
      description: string,
      outputSchema: Record<string, unknown> | null = null,
    ): Stored<PromptVersion> => ({
      owner,
      value: {
        name,
        version,
        capability: 'text.generate',
        description,
        status,
        messages,
        variables,
        outputSchema,
        contentHash: hash(JSON.stringify(messages) + name + version),
        customerTenantId: owner.customerTenantId,
        createdAt: this.iso((20 - version * 3) * DAY),
        activatedAt: status === 'draft' ? null : this.iso((19 - version * 3) * DAY),
        retiredAt: status === 'retired' ? this.iso(4 * DAY) : null,
      },
    });
    const summarize: ChatMessage[] = [
      { role: 'system', content: 'You write concise, neutral summaries.' },
      { role: 'user', content: 'Summarize in {{length}} sentences:\n\n{{text}}' },
    ];
    this.prompts = [
      prompt(
        product,
        'summarize',
        1,
        'retired',
        [{ role: 'user', content: 'Summarize: {{text}}' }],
        [{ name: 'text', required: true, maxLength: 10000 }],
        'First summary prompt.',
      ),
      prompt(
        product,
        'summarize',
        2,
        'active',
        summarize,
        [
          { name: 'text', required: true, maxLength: 20000, description: 'Text to summarize' },
          { name: 'length', required: false, maxLength: 4, description: 'Number of sentences' },
        ],
        'Summaries with a sentence budget.',
      ),
      prompt(
        product,
        'summarize',
        3,
        'draft',
        summarize,
        [
          { name: 'text', required: true, maxLength: 20000 },
          { name: 'length', required: false, maxLength: 4 },
        ],
        'Draft: tighter instructions.',
      ),
      prompt(
        product,
        'classify-ticket',
        1,
        'active',
        [
          { role: 'system', content: 'Classify the support ticket.' },
          { role: 'user', content: '{{ticket}}' },
        ],
        [{ name: 'ticket', required: true, maxLength: 8000 }],
        'Routes support tickets to a queue.',
        {
          type: 'object',
          properties: {
            queue: { type: 'string', enum: ['billing', 'technical', 'sales'] },
            urgent: { type: 'boolean' },
          },
          required: ['queue', 'urgent'],
          additionalProperties: false,
        },
      ),
      prompt(
        acme,
        'reply-draft',
        1,
        'active',
        [{ role: 'user', content: 'Draft a friendly reply to: {{message}}' }],
        [{ name: 'message', required: true, maxLength: 8000 }],
        'Acme support replies.',
      ),
    ];

    const doc = (owner: Owner, documentId: string, version: string, text: string, ageDays: number): DemoDoc => ({
      owner,
      documentId,
      version,
      status: 'ready',
      chunkCount: Math.max(1, Math.ceil(text.length / 400)),
      contentChars: text.length,
      contentHash: hash(text),
      embeddingModel: 'openai/text-embedding-3-small',
      chunkerVersion: 'v1',
      stale: false,
      errorCode: null,
      jobId: uuid(r),
      updatedAt: this.iso(ageDays * DAY),
      text,
      readyAt: 0,
    });
    this.docs = [
      doc(
        product,
        'refund-policy',
        '3',
        'Refunds are processed within 14 days of the request. Annual plans are refunded pro rata. ' +
          'Refund requests must come from the account owner. Chargebacks close the account until resolved.',
        6,
      ),
      doc(
        product,
        'security-faq',
        '1',
        'Customer data is encrypted at rest and in transit. Provider keys are held by the gateway and never ' +
          'stored in the platform database. Access is reviewed quarterly.',
        11,
      ),
      doc(
        acme,
        'acme-handbook',
        '7',
        'Acme support hours are 8am to 6pm CET on weekdays. Priority customers get a reply within 2 hours. ' +
          'Escalations go to the duty manager.',
        3,
      ),
      {
        ...doc(globex, 'globex-pricing', '2', 'Globex pricing sheet.', 2),
        status: 'failed',
        chunkCount: null,
        errorCode: 'invalid_credential',
        embeddingModel: null,
      },
    ];

    for (const d of this.docs) {
      this.jobs.push({
        owner: d.owner,
        value: {
          id: d.jobId!,
          type: 'retrieval.ingest',
          status: d.status === 'failed' ? 'failed' : 'succeeded',
          attempts: d.status === 'failed' ? 1 : 1,
          maxAttempts: 5,
          errorCode: d.errorCode,
          result: d.status === 'failed' ? null : { chunks: d.chunkCount, embeddingModel: d.embeddingModel },
          cancelRequested: false,
          payloadBytes: d.text.length + 180,
          correlationId: uuid(r),
          customerTenantId: d.owner.customerTenantId,
          resourceScope: null,
          createdAt: d.updatedAt,
          startedAt: d.updatedAt,
          finishedAt: d.updatedAt,
          readyAt: 0,
        },
      });
    }
    this.jobs.push({
      owner: product,
      value: {
        id: uuid(r),
        type: 'retrieval.ingest',
        status: 'cancelled',
        attempts: 0,
        maxAttempts: 5,
        errorCode: null,
        result: null,
        cancelRequested: true,
        payloadBytes: 2048,
        correlationId: uuid(r),
        customerTenantId: null,
        resourceScope: null,
        createdAt: this.iso(5 * DAY),
        startedAt: null,
        finishedAt: this.iso(5 * DAY - 60_000),
        readyAt: 0,
      },
    });

    // 14 days of ledger traffic across the product and two customers.
    const owners: Owner[] = [
      product,
      product,
      product,
      acme,
      acme,
      globex,
      { customerTenantId: 'acme-emea', resourceScope: null },
    ];
    const chatModels = ['openai/gpt-4o-mini', 'openai/gpt-4o-mini', 'openai/gpt-4o', 'anthropic/claude-sonnet-5-5'];
    for (let day = 13; day >= 0; day--) {
      const base = 40 + (13 - day) * 3 + Math.round(16 * Math.sin((13 - day) / 1.6) + 12 * r());
      for (let i = 0; i < base; i++) {
        const owner = pick(r, owners);
        const embed = r() < 0.18;
        const model = embed ? 'openai/text-embedding-3-small' : pick(r, chatModels);
        const failed = r() < 0.06;
        const errorCode = failed
          ? pick(r, ['rate_limited', 'timeout', 'invalid_credential', 'provider_transient'])
          : null;
        const retried = !embed && r() < 0.08;
        const input = embed ? 40 + Math.floor(r() * 400) : 120 + Math.floor(r() * 1800);
        const output = embed ? 0 : 40 + Math.floor(r() * 600);
        const startedAtMs = this.now() - day * DAY - Math.floor(r() * DAY);
        const latency = embed ? 80 + Math.floor(r() * 200) : 400 + Math.floor(r() * 2600);
        const usage = failed
          ? { source: 'unavailable' as const }
          : {
              source: 'provider_reported' as const,
              inputTokens: input,
              outputTokens: output,
              totalTokens: input + output,
            };
        const attempts: LedgerAttempt[] = [];
        if (retried) {
          attempts.push({
            attemptNumber: 1,
            model,
            provider: model.split('/')[0]!,
            outcome: 'rate_limited',
            durationMs: 120,
            usage: { source: 'unavailable' },
            providerRequestId: null,
            startedAt: new Date(startedAtMs).toISOString(),
          });
        }
        attempts.push({
          attemptNumber: attempts.length + 1,
          model,
          provider: model.split('/')[0]!,
          outcome: errorCode ?? 'success',
          durationMs: latency,
          usage,
          providerRequestId: failed ? null : `req_${uuid(r).slice(0, 12)}`,
          startedAt: new Date(startedAtMs + (retried ? 400 : 0)).toISOString(),
        });
        const started = new Date(startedAtMs);
        this.ledger.push({
          id: uuid(r),
          correlationId: uuid(r),
          status: failed ? 'failed' : 'succeeded',
          errorCode,
          capability: { id: embed ? 'text.embed' : 'text.generate', version: 1 },
          prompt: !embed && r() < 0.4 ? { name: pick(r, ['summarize', 'classify-ticket']), version: 2 } : null,
          model,
          provider: model.split('/')[0]!,
          credentialMode: 'customer_byok',
          payer: 'provider_direct',
          customerTenantId: owner.customerTenantId,
          resourceScope: null,
          actorId: r() < 0.7 ? `user-${1 + Math.floor(r() * 9)}` : null,
          attemptCount: attempts.length,
          usage,
          cost: null,
          latencyMs: latency + (retried ? 400 : 0),
          personalData: false,
          redaction: null,
          units: null,
          billingPeriod: started.toISOString().slice(0, 7),
          startedAt: started.toISOString(),
          completedAt: new Date(startedAtMs + latency).toISOString(),
          attempts,
          idempotencyKey: null,
        });
      }
    }
    this.ledger.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    // Every seventh successful generation was marked personal and redacted (no extra randomness,
    // so the rest of the seed stays the same).
    this.ledger = this.ledger.map((l, i) =>
      i % 7 === 3 && l.status === 'succeeded' && l.capability.id === 'text.generate'
        ? { ...l, personalData: true, redaction: { entities: { PERSON: 1 + (i % 3), EMAIL: 1 } } }
        : l,
    );

    this.policies.set('', {
      policy: {
        allowedModels: CATALOG.map((m) => m.id).filter((id) => id !== 'openai/text-embedding-3-large'),
        defaultModels: { chat: 'openai/gpt-4o-mini' },
        fallbackModels: { chat: ['anthropic/claude-haiku-5-5'] },
        credentialFallback: 'product',
        fallbackProviders: null,
        personalDataMode: true,
        redaction: { ...DEFAULT_REDACTION_POLICY, mode: 'allowed', documentModes: ['text', 'image'] },
      },
      updatedAt: this.iso(8 * DAY),
    });
    this.policies.set('acme', {
      policy: {
        allowedModels: ['openai/gpt-4o-mini', 'openai/gpt-4o', 'openai/text-embedding-3-small'],
        defaultModels: { chat: 'openai/gpt-4o' },
        fallbackModels: {},
        credentialFallback: null,
        fallbackProviders: null,
        personalDataMode: false,
        redaction: DEFAULT_REDACTION_POLICY,
      },
      updatedAt: this.iso(4 * DAY),
    });
    this.quotas.set('|day', { maxRequests: 500, maxTokens: 1_500_000, maxConcurrent: 20 });
    this.quotas.set('|month', { maxRequests: 12_000, maxTokens: 30_000_000, maxConcurrent: null });
    this.quotas.set('acme|day', { maxRequests: 150, maxTokens: 400_000, maxConcurrent: 5 });

    const event = (owner: Owner, action: string, targetType: string, ageMin: number, meta: Record<string, unknown>) =>
      this.audit.push({
        owner,
        value: {
          id: uuid(r),
          action,
          targetType,
          targetId: uuid(r),
          outcome: 'success',
          actorId: pick(r, ['user-1', 'user-4', null]),
          apiKeyId: 'a1b2c3d4e5f6a7b8c9d0e1f2',
          correlationId: uuid(r),
          metadata: meta,
          occurredAt: this.iso(ageMin * 60_000),
        },
      });
    event(product, 'credential.created', 'credential', 64 * 1440, { provider: 'openai', mode: 'customer_byok' });
    event(product, 'credential.created', 'credential', 41 * 1440, { provider: 'anthropic', mode: 'customer_byok' });
    event(product, 'credential.rotated', 'credential', 9 * 1440, { provider: 'openai' });
    event(product, 'model_policy.updated', 'model_policy', 8 * 1440, { level: 'product' });
    event(product, 'prompt.version_created', 'prompt_version', 6 * 1440, { name: 'summarize', version: 3 });
    event(product, 'prompt.version_retired', 'prompt_version', 4 * 1440, { name: 'summarize', version: 1 });
    event(product, 'billing_policy.updated', 'billing_policy', 3 * 1440, {
      byok_payer: 'inherit',
      platform_managed_payer: 'product_tenant',
    });
    event(acme, 'credential.created', 'credential', 22 * 1440, { provider: 'openai', mode: 'customer_byok' });
    event(acme, 'credential.disabled', 'credential', 2 * 1440, { provider: 'mistral' });
    event(acme, 'document.deleted', 'retrieval_document', 600, { document_id: 'old-faq' });
    event(globex, 'credential.marked_invalid', 'credential', 300, { provider: 'openai' });
    this.audit.sort((a, b) => b.value.occurredAt.localeCompare(a.value.occurredAt));
  }

  // Advances simulated ingestion jobs: queued → running → succeeded.
  tick(): void {
    const now = this.now();
    for (const j of this.jobs) {
      const job = j.value;
      if (job.readyAt === 0 || job.status === 'cancelled') continue;
      if (job.status === 'queued' && now >= job.readyAt - 1500) {
        j.value = { ...job, status: 'running', attempts: 1, startedAt: new Date(now).toISOString() };
      } else if (job.status === 'running' && now >= job.readyAt) {
        const doc = this.docs.find((d) => d.jobId === job.id);
        const chunks = doc ? Math.max(1, Math.ceil(doc.text.length / 400)) : 0;
        j.value = {
          ...job,
          status: 'succeeded',
          result: { chunks, embeddingModel: 'openai/text-embedding-3-small' },
          finishedAt: new Date(now).toISOString(),
          readyAt: 0,
        };
        if (doc) {
          this.docs = this.docs.map((d) =>
            d === doc
              ? {
                  ...d,
                  status: 'ready',
                  chunkCount: chunks,
                  embeddingModel: 'openai/text-embedding-3-small',
                  updatedAt: new Date(now).toISOString(),
                }
              : d,
          );
        }
      }
    }
  }
}

// ---- request handling ----------------------------------------------------------------------------

interface Ctx {
  readonly persona: DemoPersona;
  readonly owner: Owner;
  readonly actorId: string | null;
  readonly correlationId: string;
}

function forbidden(
  code = 'tenant_context_denied',
  message = 'The tenant context is not allowed for this key',
): ApiError {
  return new ApiError(403, code, message, null);
}
function notFound(): ApiError {
  return new ApiError(404, 'not_found', 'Resource not found');
}
function badRequest(details: { path: string; message: string }[], message = 'Validation failed'): ApiError {
  return new ApiError(400, 'validation_failed', message, null, details);
}
function aiError(status: number, code: string, message: string, retryable = false): ApiError {
  return new ApiError(status, `ai_${code}`, message, null, [], retryable);
}

function sameOwner(a: Owner, b: Owner): boolean {
  return (
    a.customerTenantId === b.customerTenantId &&
    (a.resourceScope?.type ?? null) === (b.resourceScope?.type ?? null) &&
    (a.resourceScope?.id ?? null) === (b.resourceScope?.id ?? null)
  );
}

function stripOwner<T>(s: Stored<T>): T {
  return s.value;
}

function withoutInternal<T extends object>(value: T, keys: readonly string[]): T {
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const k of keys) delete copy[k];
  return copy as T;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

export class DemoApi implements Api {
  readonly mode = 'demo' as const;

  constructor(
    readonly persona: DemoPersona,
    readonly claims: TenantClaims = persona.defaultClaims,
    readonly store: DemoStore = new DemoStore(),
    private readonly latencyMs = 180,
  ) {}

  withClaims(claims: TenantClaims): Api {
    return new DemoApi(this.persona, claims, this.store, this.latencyMs);
  }

  async request<T>(method: HttpMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    await this.delay(signal);
    this.store.tick();
    // Responses are copies, so callers can never mutate the store.
    return clone(this.handle(method, path, body)) as T;
  }

  private context(): Ctx {
    if (invalidClaims(this.claims).length > 0)
      throw badRequest([{ path: 'headers', message: 'Invalid tenant header' }]);
    const customer = this.claims.customerTenantId || null;
    const allowed = this.persona.allowedCustomerTenantIds;
    if (customer !== null) {
      const c = this.store.customers.get(customer);
      if (c === undefined || c.status !== 'active') throw forbidden();
      if (allowed !== null && !allowed.includes(customer)) throw forbidden();
    } else if (allowed !== null) {
      throw forbidden();
    }
    const resourceScope =
      this.claims.resourceType && this.claims.resourceId
        ? { type: this.claims.resourceType, id: this.claims.resourceId }
        : null;
    return {
      persona: this.persona,
      owner: { customerTenantId: customer, resourceScope },
      actorId: this.claims.actorId || null,
      correlationId: uuid(this.store.rand),
    };
  }

  private need(ctx: Ctx, ...scopes: PlatformAction[]): void {
    for (const s of scopes) {
      if (!ctx.persona.scopes.includes(s)) throw forbidden('insufficient_scope', 'The API key lacks a required scope');
    }
  }

  private audit(
    ctx: Ctx,
    action: string,
    targetType: string,
    targetId: string | null,
    metadata: Record<string, unknown>,
  ) {
    this.store.audit.unshift({
      owner: ctx.owner,
      value: {
        id: uuid(this.store.rand),
        action,
        targetType,
        targetId,
        outcome: 'success',
        actorId: ctx.actorId,
        apiKeyId: 'demo0000000000000000demo',
        correlationId: ctx.correlationId,
        metadata,
        occurredAt: new Date(this.store.now()).toISOString(),
      },
    });
  }

  private handle(method: HttpMethod, rawPath: string, body: unknown): unknown {
    const url = new URL(rawPath, 'http://demo.invalid');
    const path = url.pathname;
    const q = url.searchParams;
    const ctx = this.context();
    const m = (pattern: RegExp) => pattern.exec(path);
    let match: RegExpExecArray | null;

    if (method === 'GET' && path === '/v1/context') {
      const res: ContextResponse = {
        apiKeyId: 'demo0000000000000000demo',
        productTenantId: PRODUCT,
        customerTenantId: ctx.owner.customerTenantId,
        resourceScope: ctx.owner.resourceScope,
        actorId: ctx.actorId,
        scopes: ctx.persona.scopes,
        environment: ENVIRONMENT,
      };
      return res;
    }
    if (method === 'GET' && path === '/v1/capabilities') {
      this.need(ctx, 'ai:invoke');
      return { capabilities: CAPABILITIES };
    }
    if (method === 'POST' && path === '/v1/playground/invoke') {
      this.need(ctx, 'ai:invoke');
      return this.invoke(ctx, body as AIRequest);
    }
    if (method === 'POST' && path === '/v1/playground/stream') {
      throw new Error('Use stream() for /v1/playground/stream');
    }

    // models and policy
    if (method === 'GET' && path === '/v1/models') {
      this.need(ctx, 'models:read');
      const eff = this.effectivePolicy(ctx);
      return {
        catalogVersion: CATALOG_VERSION,
        models: CATALOG.filter((c) => eff.allowedModels.includes(c.id)).map((c) => ({
          ...c,
          defaultFor: Object.entries(eff.defaults)
            .filter(([, d]) => d.modelId === c.id)
            .map(([cap]) => cap),
        })),
      };
    }
    if (path === '/v1/model-policy') {
      if (method === 'GET') {
        this.need(ctx, 'models:read');
        return this.policyView(ctx);
      }
      if (method === 'PUT') {
        this.need(ctx, 'models:manage');
        const p = body as Partial<ModelPolicy>;
        const redaction = { ...DEFAULT_REDACTION_POLICY, ...(p.redaction ?? {}) };
        const redactionProblems = checkRedactionPolicy(redaction);
        if (redactionProblems.length > 0) throw badRequest(redactionProblems);
        const unknown = [
          ...(p.allowedModels ?? []),
          ...Object.values(p.defaultModels ?? {}),
          ...Object.values(p.fallbackModels ?? {}).flat(),
        ].filter((id) => !CATALOG.some((c) => c.id === id));
        if (unknown.length > 0) throw badRequest([{ path: 'allowedModels', message: 'unknown model' }]);
        if (ctx.owner.customerTenantId !== null) {
          // ADR 0016 / docs/model-policy.md: a customer policy may only narrow the product's.
          const product = this.store.policies.get('')?.policy;
          const outside = (p.allowedModels ?? []).filter(
            (id) => product?.allowedModels != null && !product.allowedModels.includes(id),
          );
          if (outside.length > 0) {
            throw new ApiError(400, 'invalid_model_policy', 'The policy is not valid', null, [
              { path: 'allowedModels', message: 'includes a model the product policy does not allow' },
            ]);
          }
          if (p.personalDataMode === true) {
            throw new ApiError(400, 'invalid_model_policy', 'The policy is not valid', null, [
              { path: 'personalDataMode', message: 'can only be enabled on the product policy' },
            ]);
          }
          if (JSON.stringify(redaction) !== JSON.stringify(DEFAULT_REDACTION_POLICY)) {
            throw new ApiError(400, 'invalid_model_policy', 'The policy is not valid', null, [
              { path: 'redaction', message: 'can only be set on the product policy' },
            ]);
          }
          if (p.credentialFallback === 'product' && product?.credentialFallback !== 'product') {
            throw new ApiError(400, 'invalid_model_policy', 'The policy is not valid', null, [
              { path: 'credentialFallback', message: 'the product policy does not enable the product credential' },
            ]);
          }
          if ((p.fallbackProviders ?? []).some((id) => product?.fallbackProviders?.includes(id) === false)) {
            throw new ApiError(400, 'invalid_model_policy', 'The policy is not valid', null, [
              { path: 'fallbackProviders', message: 'not allowed by the product policy' },
            ]);
          }
        }
        this.store.policies.set(ctx.owner.customerTenantId ?? '', {
          policy: {
            allowedModels: p.allowedModels ?? null,
            defaultModels: p.defaultModels ?? {},
            fallbackModels: p.fallbackModels ?? {},
            credentialFallback: p.credentialFallback ?? null,
            fallbackProviders: p.fallbackProviders ?? null,
            personalDataMode: p.personalDataMode ?? false,
            redaction,
          },
          updatedAt: new Date(this.store.now()).toISOString(),
        });
        this.audit(ctx, 'model_policy.updated', 'model_policy', null, {
          level: ctx.owner.customerTenantId === null ? 'product' : 'customer',
        });
        return this.policyView(ctx);
      }
    }

    // credentials
    if (path === '/v1/credentials') {
      if (method === 'GET') {
        this.need(ctx, 'credentials:read');
        return { credentials: this.ownCredentials(ctx).map(stripOwner) };
      }
      if (method === 'POST') {
        this.need(ctx, 'credentials:manage');
        const b = body as { provider?: string; apiKey?: string; defaultModel?: string };
        const problems: { path: string; message: string }[] = [];
        if (!(BYOK_PROVIDERS as readonly string[]).includes(b.provider ?? '')) {
          problems.push({ path: 'provider', message: 'Invalid option' });
        }
        if (typeof b.apiKey !== 'string' || b.apiKey.length < 8 || !/^[\x21-\x7e]+$/.test(b.apiKey)) {
          problems.push({ path: 'apiKey', message: 'must be at least 8 printable characters without whitespace' });
        }
        if (problems.length > 0) throw badRequest(problems);
        const now = new Date(this.store.now()).toISOString();
        // Only the last four characters are kept as a hint, as the platform does. The key is
        // dropped here and never stored.
        const credential: Credential = {
          id: uuid(this.store.rand),
          provider: b.provider!,
          mode: 'customer_byok',
          status: 'active',
          keyHint: b.apiKey!.slice(-4),
          defaultModel: b.defaultModel ?? null,
          customerTenantId: ctx.owner.customerTenantId,
          lastErrorCode: null,
          createdAt: now,
          updatedAt: now,
          rotatedAt: null,
          zeroRetentionAttestedAt: null,
        };
        this.store.credentials.push({ owner: { ...ctx.owner, resourceScope: null }, value: credential });
        this.audit(ctx, 'credential.created', 'credential', credential.id, {
          provider: credential.provider,
          mode: credential.mode,
        });
        return credential;
      }
    }
    if ((match = m(/^\/v1\/credentials\/([^/]+)\/zero-retention-attestation$/))) {
      this.need(ctx, 'credentials:manage');
      const found = this.ownCredentials(ctx).find((c) => c.value.id === decodeURIComponent(match![1]!));
      if (!found) throw notFound();
      const now = new Date(this.store.now()).toISOString();
      if (method === 'POST') {
        if ((body as { confirm?: unknown } | undefined)?.confirm !== true)
          throw badRequest([{ path: 'confirm', message: 'Invalid input: expected true' }]);
        if (found.value.status !== 'active')
          throw new ApiError(409, 'conflict', 'The credential is not in a state that allows this operation');
        found.value = { ...found.value, zeroRetentionAttestedAt: now, updatedAt: now };
        this.audit(ctx, 'credential.zero_retention_attested', 'credential', found.value.id, {
          provider: found.value.provider,
        });
        return found.value;
      }
      if (method === 'DELETE') {
        found.value = { ...found.value, zeroRetentionAttestedAt: null, updatedAt: now };
        this.audit(ctx, 'credential.zero_retention_revoked', 'credential', found.value.id, {
          provider: found.value.provider,
        });
        return found.value;
      }
    }
    if ((match = m(/^\/v1\/credentials\/([^/]+)(?:\/(rotate|disable|enable))?$/))) {
      const [, id, action] = match;
      const found = this.ownCredentials(ctx).find((c) => c.value.id === decodeURIComponent(id!));
      if (method === 'GET' && action === undefined) {
        this.need(ctx, 'credentials:read');
        if (!found) throw notFound();
        return found.value;
      }
      this.need(ctx, 'credentials:manage');
      if (!found) throw notFound();
      const now = new Date(this.store.now()).toISOString();
      if (method === 'DELETE' && action === undefined) {
        this.store.credentials = this.store.credentials.filter((c) => c !== found);
        this.audit(ctx, 'credential.deleted', 'credential', found.value.id, { provider: found.value.provider });
        return undefined;
      }
      if (method === 'POST' && action === 'rotate') {
        const key = (body as { apiKey?: string }).apiKey;
        if (typeof key !== 'string' || key.length < 8)
          throw badRequest([{ path: 'apiKey', message: 'must be at least 8 characters' }]);
        found.value = {
          ...found.value,
          keyHint: key.slice(-4),
          status: 'active',
          lastErrorCode: null,
          rotatedAt: now,
          updatedAt: now,
          // A new key may belong to another provider account: the attestation does not carry over.
          zeroRetentionAttestedAt: null,
        };
        this.audit(ctx, 'credential.rotated', 'credential', found.value.id, { provider: found.value.provider });
        return found.value;
      }
      if (method === 'POST' && (action === 'disable' || action === 'enable')) {
        if (action === 'enable' && found.value.status !== 'disabled') {
          throw new ApiError(409, 'conflict', 'Only a disabled credential can be enabled');
        }
        found.value = { ...found.value, status: action === 'disable' ? 'disabled' : 'active', updatedAt: now };
        this.audit(ctx, `credential.${action}d`, 'credential', found.value.id, { provider: found.value.provider });
        return found.value;
      }
    }

    // prompts
    if (path === '/v1/prompts') {
      if (method === 'GET') {
        this.need(ctx, 'prompts:read');
        return {
          prompts: this.ownPrompts(ctx)
            .map(stripOwner)
            .sort((a, b) => a.name.localeCompare(b.name) || b.version - a.version),
        };
      }
      if (method === 'POST') {
        this.need(ctx, 'prompts:manage');
        return this.createPrompt(ctx, body as PromptVersionInput);
      }
    }
    if ((match = m(/^\/v1\/prompts\/([^/]+)\/versions(?:\/(\d+)(?:\/(activate|retire))?)?$/))) {
      const name = decodeURIComponent(match[1]!);
      const version = match[2] === undefined ? undefined : Number(match[2]);
      const action = match[3];
      const versions = this.ownPrompts(ctx).filter((p) => p.value.name === name);
      if (method === 'GET' && version === undefined) {
        this.need(ctx, 'prompts:read');
        if (versions.length === 0) throw notFound();
        return { versions: versions.map(stripOwner).sort((a, b) => b.version - a.version) };
      }
      const found = versions.find((p) => p.value.version === version);
      if (method === 'GET' && action === undefined) {
        this.need(ctx, 'prompts:read');
        if (!found) throw notFound();
        return found.value;
      }
      if (method === 'POST' && action !== undefined) {
        this.need(ctx, 'prompts:manage');
        if (!found) throw notFound();
        const from = action === 'activate' ? ['draft'] : ['draft', 'active'];
        if (!from.includes(found.value.status)) {
          throw new ApiError(409, 'conflict', `Only a ${from.join(' or ')} version can be ${action}d`);
        }
        const now = new Date(this.store.now()).toISOString();
        found.value =
          action === 'activate'
            ? { ...found.value, status: 'active', activatedAt: now }
            : { ...found.value, status: 'retired', retiredAt: now };
        this.audit(ctx, `prompt.version_${action}d`, 'prompt_version', `${name}@${found.value.version}`, {
          name,
          version: found.value.version,
        });
        return found.value;
      }
    }

    // retrieval
    if (path === '/v1/retrieval/documents') {
      if (method === 'GET') {
        this.need(ctx, 'documents:read');
        return { documents: this.ownDocs(ctx).map((d) => this.docView(d)) };
      }
      if (method === 'POST') {
        this.need(ctx, 'documents:write');
        return this.ingest(ctx, body as Record<string, unknown>);
      }
    }
    if ((match = m(/^\/v1\/retrieval\/documents\/([^/]+)$/))) {
      const id = decodeURIComponent(match[1]!);
      const found = this.ownDocs(ctx).find((d) => d.documentId === id);
      if (method === 'GET') {
        this.need(ctx, 'documents:read');
        if (!found) throw notFound();
        return this.docView(found);
      }
      if (method === 'DELETE') {
        this.need(ctx, 'documents:write');
        if (!found) throw notFound();
        this.store.docs = this.store.docs.filter((d) => d !== found);
        this.audit(ctx, 'document.deleted', 'retrieval_document', id, { document_id: id });
        return undefined;
      }
    }
    if (method === 'POST' && path === '/v1/retrieval/query') {
      this.need(ctx, 'documents:read');
      const b = body as { query?: string; topK?: number; documentIds?: string[] };
      if (!b.query) throw badRequest([{ path: 'query', message: 'Required' }]);
      return {
        embeddingModel: 'openai/text-embedding-3-small',
        chunks: this.search(ctx, b.query, b.topK ?? 5, b.documentIds),
      };
    }
    if (method === 'POST' && path === '/v1/retrieval/answer') {
      this.need(ctx, 'documents:read', 'ai:invoke');
      const b = body as { question?: string; topK?: number; documentIds?: string[]; model?: string };
      if (!b.question) throw badRequest([{ path: 'question', message: 'Required' }]);
      const chunks = this.search(ctx, b.question, b.topK ?? 5, b.documentIds);
      if (chunks.length === 0) return { answer: null, model: null, citations: [], usedRefs: [] };
      const top = chunks[0]!;
      const sentence = top.text.split('. ')[0]!.replace(/\.$/, '');
      const answer = chunks.length > 1 ? `${sentence} [1]. See also the related source [2].` : `${sentence} [1].`;
      return {
        answer,
        model: b.model ?? this.effectivePolicy(ctx).defaults['chat']?.modelId ?? PLATFORM_DEFAULTS['chat'],
        citations: chunks,
        usedRefs: chunks.length > 1 ? [1, 2] : [1],
      };
    }

    // web (ADR 0032): fixed pages, since tests never reach the network
    if (method === 'POST' && path === '/v1/web/search') {
      this.need(ctx, 'ai:invoke');
      return this.webSearch(ctx, body as WebSearchRequest);
    }
    if (method === 'POST' && path === '/v1/web/fetch') {
      this.need(ctx, 'ai:invoke');
      return { pages: this.webFetch(ctx, (body as WebFetchRequest).urls) };
    }
    if (method === 'POST' && path === '/v1/web/answer') {
      this.need(ctx, 'ai:invoke');
      const b = body as WebAnswerRequest;
      const { question, searchQuery, model, maxSources, ...filters } = b;
      const found = this.webSearch(ctx, { ...filters, query: searchQuery ?? question });
      const pages = this.webFetch(
        ctx,
        found.results.slice(0, maxSources ?? 4).map((x) => x.url),
      );
      const sources = pages.map((p) => ({ url: p.url, title: p.title, outcome: p.outcome }));
      const read = pages.find((p) => p.outcome === 'ok');
      if (!read) return { answer: null, model: null, citations: [], sources };
      const answered = this.invoke(ctx, {
        capability: 'text.generate',
        ...(model !== undefined && { model }),
        input: { messages: [{ role: 'user', content: question }] },
      });
      return {
        answer: 'Refunds are paid within 14 days [1].',
        model: answered.model.id,
        citations: [{ ref: 1, url: read.url, title: read.title, quote: 'Refunds are paid within 14 days.' }],
        sources,
      };
    }

    // jobs
    if (method === 'GET' && path === '/v1/jobs') {
      this.need(ctx, 'jobs:read');
      return {
        jobs: this.page(
          this.ownJobs(ctx).map((j) => this.jobView(j.value)),
          q,
          (j) => j.createdAt,
        ).items,
      };
    }
    if ((match = m(/^\/v1\/jobs\/([^/]+)(\/cancel)?$/))) {
      const found = this.ownJobs(ctx).find((j) => j.value.id === decodeURIComponent(match![1]!));
      if (method === 'GET' && match[2] === undefined) {
        this.need(ctx, 'jobs:read');
        if (!found) throw notFound();
        return this.jobView(found.value);
      }
      if (method === 'POST' && match[2] !== undefined) {
        this.need(ctx, 'jobs:manage');
        if (!found) throw notFound();
        if (found.value.status === 'queued') {
          found.value = {
            ...found.value,
            status: 'cancelled',
            cancelRequested: true,
            finishedAt: new Date(this.store.now()).toISOString(),
            readyAt: 0,
          };
        } else if (found.value.status === 'running') {
          found.value = { ...found.value, cancelRequested: true };
        }
        this.audit(ctx, 'job.cancel_requested', 'job', found.value.id, { type: found.value.type });
        return this.jobView(found.value);
      }
    }

    // usage, quotas, billing, audit
    if (method === 'GET' && path === '/v1/usage/summary') {
      this.need(ctx, 'usage:read');
      return this.summary(ctx, q);
    }
    if (method === 'GET' && path === '/v1/usage/requests') {
      this.need(ctx, 'usage:read');
      return {
        requests: this.page(
          this.ownLedger(ctx).map((r) => withoutInternal(r, ['attempts', 'idempotencyKey'])),
          q,
          (r) => r.startedAt,
          500,
        ).items,
      };
    }
    if ((match = m(/^\/v1\/usage\/requests\/([^/]+)$/)) && method === 'GET') {
      this.need(ctx, 'usage:read');
      const found = this.ownLedger(ctx).find((r) => r.id === decodeURIComponent(match![1]!));
      if (!found) throw notFound();
      return withoutInternal(found, ['idempotencyKey']);
    }
    if (method === 'GET' && path === '/v1/quotas') {
      this.need(ctx, 'usage:read');
      return { quotas: this.quotaStatuses(ctx) };
    }
    if ((match = m(/^\/v1\/quotas\/(day|month)$/)) && method === 'PUT') {
      this.need(ctx, 'billing:manage');
      if (ctx.owner.resourceScope !== null) throw forbidden('forbidden', 'Quotas apply to products and customers');
      const limits = body as QuotaLimits;
      const key = `${ctx.owner.customerTenantId ?? ''}|${match[1]}`;
      if (limits.maxRequests === null && limits.maxTokens === null && limits.maxConcurrent === null) {
        this.store.quotas.delete(key);
      } else {
        this.store.quotas.set(key, limits);
      }
      this.audit(ctx, 'quota.updated', 'quota', match[1]!, { window: match[1] });
      return { quotas: this.quotaStatuses(ctx) };
    }
    if (path === '/v1/billing-policy') {
      if (method === 'GET') {
        this.need(ctx, 'usage:read');
        return this.billingView(ctx);
      }
      if (method === 'PUT') {
        this.need(ctx, 'billing:manage');
        const b = body as BillingPolicy;
        this.store.billing.set(ctx.owner.customerTenantId ?? '', {
          byokPayer: b.byokPayer ?? null,
          platformManagedPayer: b.platformManagedPayer ?? null,
        });
        this.audit(ctx, 'billing_policy.updated', 'billing_policy', null, {
          byok_payer: b.byokPayer ?? 'inherit',
          platform_managed_payer: b.platformManagedPayer ?? 'inherit',
        });
        return this.billingView(ctx);
      }
    }
    if (method === 'GET' && path === '/v1/audit-events') {
      this.need(ctx, 'audit:read');
      return {
        events: this.page(
          this.store.audit.filter((e) => sameOwner(e.owner, ctx.owner)).map(stripOwner),
          q,
          (e) => e.occurredAt,
        ).items,
      };
    }

    throw new ApiError(404, 'not_found', 'Resource not found');
  }

  // ---- helpers ------------------------------------------------------------------------------------

  private page<T>(items: T[], q: URLSearchParams, at: (t: T) => string, max = 200): { items: T[] } {
    const limit = Math.min(Number(q.get('limit') ?? 50) || 50, max);
    const before = q.get('before');
    const sorted = [...items].sort((a, b) => at(b).localeCompare(at(a)));
    return { items: sorted.filter((i) => before === null || at(i) < before).slice(0, limit) };
  }

  private ownCredentials(ctx: Ctx) {
    // Credentials belong to the product or a customer, never to a resource scope.
    const owner = { customerTenantId: ctx.owner.customerTenantId, resourceScope: null };
    return this.store.credentials.filter((c) => sameOwner(c.owner, owner));
  }
  private ownPrompts(ctx: Ctx) {
    const owner = { customerTenantId: ctx.owner.customerTenantId, resourceScope: null };
    return this.store.prompts.filter((p) => sameOwner(p.owner, owner));
  }
  private ownDocs(ctx: Ctx) {
    return this.store.docs.filter((d) => sameOwner(d.owner, ctx.owner));
  }
  private ownJobs(ctx: Ctx) {
    return this.store.jobs.filter((j) => sameOwner(j.owner, ctx.owner));
  }
  private ownLedger(ctx: Ctx) {
    return this.store.ledger.filter((r) =>
      sameOwner({ customerTenantId: r.customerTenantId, resourceScope: r.resourceScope }, ctx.owner),
    );
  }

  private docView(d: DemoDoc): RetrievalDocument {
    return withoutInternal(d, ['owner', 'text', 'readyAt']);
  }
  private jobView(j: DemoJob): Job {
    return withoutInternal(j, ['readyAt']);
  }

  private effectivePolicy(ctx: Ctx) {
    const product = this.store.policies.get('')?.policy;
    const customer =
      ctx.owner.customerTenantId === null ? undefined : this.store.policies.get(ctx.owner.customerTenantId)?.policy;
    let allowed = CATALOG.filter((c) => c.status === 'active').map((c) => c.id);
    for (const p of [product, customer]) {
      if (p?.allowedModels) allowed = allowed.filter((id) => p.allowedModels!.includes(id));
    }
    const defaults: Record<string, { modelId: string; source: string }> = {};
    for (const cap of ['chat', 'embeddings']) {
      const fromCustomer = customer?.defaultModels[cap];
      const fromProduct = product?.defaultModels[cap];
      if (fromCustomer && allowed.includes(fromCustomer)) defaults[cap] = { modelId: fromCustomer, source: 'customer' };
      else if (fromProduct && allowed.includes(fromProduct))
        defaults[cap] = { modelId: fromProduct, source: 'product' };
      else if (PLATFORM_DEFAULTS[cap] && allowed.includes(PLATFORM_DEFAULTS[cap])) {
        defaults[cap] = { modelId: PLATFORM_DEFAULTS[cap], source: 'platform' };
      }
    }
    const fallbacks: Record<string, string[]> = {};
    for (const cap of ['chat', 'embeddings']) {
      const list = customer?.fallbackModels[cap] ?? product?.fallbackModels[cap];
      if (list) fallbacks[cap] = list.filter((id) => allowed.includes(id));
    }
    const credentialFallback =
      product?.credentialFallback === 'product' && customer?.credentialFallback !== 'none' ? 'product' : 'none';
    return {
      allowedModels: allowed,
      defaults,
      fallbacks,
      credentialFallback,
      fallbackProviders:
        credentialFallback === 'none'
          ? []
          : BYOK_PROVIDERS.filter((id) =>
              [product, customer].every((l) => l?.fallbackProviders == null || l.fallbackProviders.includes(id)),
            ),
      personalDataMode: product?.personalDataMode ?? false,
      redaction: product?.redaction ?? DEFAULT_REDACTION_POLICY,
    };
  }

  private policyView(ctx: Ctx) {
    const own = this.store.policies.get(ctx.owner.customerTenantId ?? '');
    return {
      level: ctx.owner.customerTenantId === null ? 'product' : 'customer',
      policy: own?.policy ?? null,
      updatedAt: own?.updatedAt ?? null,
      effective: this.effectivePolicy(ctx),
      catalogVersion: CATALOG_VERSION,
    };
  }

  private billingView(ctx: Ctx) {
    return {
      level: ctx.owner.customerTenantId === null ? 'product' : 'customer',
      policy: this.store.billing.get(ctx.owner.customerTenantId ?? '') ?? null,
      defaults: { customer_byok: 'provider_direct', platform_managed: 'platform' },
    };
  }

  private quotaStatuses(ctx: Ctx) {
    const now = new Date(this.store.now());
    const levels: { key: string; level: 'product' | 'customer'; customer: string | null }[] = [
      { key: '', level: 'product', customer: null },
    ];
    if (ctx.owner.customerTenantId !== null) {
      levels.push({ key: ctx.owner.customerTenantId, level: 'customer', customer: ctx.owner.customerTenantId });
    }
    const out = [];
    for (const { key, level, customer } of levels) {
      for (const window of ['day', 'month'] as QuotaWindow[]) {
        const limits = this.store.quotas.get(`${key}|${window}`);
        if (!limits) continue;
        const start =
          window === 'day'
            ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
            : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const end =
          window === 'day'
            ? new Date(start.getTime() + DAY)
            : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
        const rows = this.store.ledger.filter(
          (r) => r.startedAt >= start.toISOString() && (level === 'product' || r.customerTenantId === customer),
        );
        out.push({
          window,
          level,
          windowStart: start.toISOString(),
          windowEnd: end.toISOString(),
          ...limits,
          requests: rows.length,
          tokens: rows.reduce((s, r) => s + (r.usage.totalTokens ?? 0), 0),
          concurrent: 0,
        });
      }
    }
    return out;
  }

  private summary(ctx: Ctx, q: URLSearchParams) {
    const from = q.get('from');
    const to = q.get('to');
    const problems: { path: string; message: string }[] = [];
    if (!from || Number.isNaN(Date.parse(from))) problems.push({ path: 'from', message: 'Invalid ISO datetime' });
    if (!to || Number.isNaN(Date.parse(to))) problems.push({ path: 'to', message: 'Invalid ISO datetime' });
    const groupBy = (q.get('groupBy') ?? '').split(',').filter((g) => g !== '') as GroupBy[];
    if (groupBy.some((g) => !GROUP_BY.includes(g)) || groupBy.length > 4) {
      problems.push({ path: 'groupBy', message: 'Invalid group' });
    }
    if (problems.length === 0 && Date.parse(to!) <= Date.parse(from!)) {
      problems.push({ path: 'to', message: 'to must be after from' });
    }
    if (problems.length > 0) throw badRequest(problems);
    const customerParam = q.get('customerTenantId');
    let rows: DemoLedger[];
    if (customerParam !== null) {
      if (ctx.owner.customerTenantId !== null || ctx.owner.resourceScope !== null) {
        throw badRequest([
          { path: 'customerTenantId', message: 'customerTenantId can only be used by product-level callers' },
        ]);
      }
      rows =
        customerParam === '*'
          ? this.store.ledger
          : this.store.ledger.filter((r) => r.customerTenantId === customerParam && r.resourceScope === null);
    } else {
      rows = this.ownLedger(ctx);
    }
    rows = rows.filter(
      (r) => r.startedAt >= new Date(from!).toISOString() && r.startedAt < new Date(to!).toISOString(),
    );
    const groups = new Map<string, { group: Record<string, string | null>; rows: DemoLedger[] }>();
    for (const r of rows) {
      const group: Record<string, string | null> = {};
      for (const g of groupBy) {
        group[g] =
          g === 'capability'
            ? r.capability.id
            : g === 'customer'
              ? r.customerTenantId
              : ((r as unknown as Record<string, string | null>)[g] ?? null);
      }
      const k = JSON.stringify(group);
      const entry = groups.get(k) ?? { group, rows: [] };
      entry.rows.push(r);
      groups.set(k, entry);
    }
    const summaryRows: UsageSummaryRow[] = [...groups.values()].map(({ group, rows: rs }) => ({
      group,
      requests: rs.length,
      succeeded: rs.filter((r) => r.status === 'succeeded').length,
      failed: rs.filter((r) => r.status === 'failed').length,
      attempts: rs.reduce((s, r) => s + r.attemptCount, 0),
      inputTokens: rs.reduce((s, r) => s + (r.usage.inputTokens ?? 0), 0),
      outputTokens: rs.reduce((s, r) => s + (r.usage.outputTokens ?? 0), 0),
      totalTokens: rs.reduce((s, r) => s + (r.usage.totalTokens ?? 0), 0),
      attemptsWithoutUsage: rs.reduce(
        (s, r) => s + r.attempts.filter((a) => a.usage.source === 'unavailable').length,
        0,
      ),
    }));
    summaryRows.sort((a, b) => b.requests - a.requests);
    return {
      from,
      to,
      groupBy,
      rows: summaryRows,
      requestsWithoutUsage: rows.filter((r) => r.usage.source === 'unavailable').length,
    };
  }

  private createPrompt(ctx: Ctx, input: PromptVersionInput): PromptVersion {
    const problems: { path: string; message: string }[] = [];
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(input.name ?? '')) {
      problems.push({ path: 'name', message: 'must be lowercase letters, digits, ".", "_" or "-"' });
    }
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
      problems.push({ path: 'messages', message: 'at least one message' });
    }
    const declared = new Set((input.variables ?? []).map((v) => v.name));
    (input.messages ?? []).forEach((msg, i) => {
      for (const match of msg.content.matchAll(/\{\{\s*([a-z][a-z0-9_]{0,63})\s*\}\}/g)) {
        if (!declared.has(match[1]!))
          problems.push({ path: `messages.${i}.content`, message: 'uses an undeclared variable' });
      }
    });
    if (problems.length > 0) throw badRequest(problems);
    const owner = { customerTenantId: ctx.owner.customerTenantId, resourceScope: null };
    const existing = this.ownPrompts(ctx).filter((p) => p.value.name === input.name);
    const version = existing.reduce((max, p) => Math.max(max, p.value.version), 0) + 1;
    const now = new Date(this.store.now()).toISOString();
    const value: PromptVersion = {
      name: input.name,
      version,
      capability: input.capability,
      description: input.description ?? null,
      status: input.activate ? 'active' : 'draft',
      messages: input.messages,
      variables: input.variables.map((v) => ({
        name: v.name,
        required: v.required,
        maxLength: v.maxLength,
        ...(v.description !== undefined && { description: v.description }),
      })),
      outputSchema: input.outputSchema ?? null,
      contentHash: hash(JSON.stringify(input.messages) + JSON.stringify(input.variables)),
      customerTenantId: owner.customerTenantId,
      createdAt: now,
      activatedAt: input.activate ? now : null,
      retiredAt: null,
    };
    this.store.prompts.push({ owner, value });
    this.audit(ctx, 'prompt.version_created', 'prompt_version', `${value.name}@${version}`, {
      name: value.name,
      version,
    });
    return value;
  }

  private ingest(ctx: Ctx, body: Record<string, unknown>) {
    const documentId = body['documentId'];
    const version = body['version'];
    const content = body['content'] as
      { type?: string; text?: string; base64?: string; mediaType?: string } | undefined;
    const problems: { path: string; message: string }[] = [];
    if (typeof documentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(documentId)) {
      problems.push({ path: 'documentId', message: 'must be a document ID (letters, digits, ".", "_", ":", "-")' });
    }
    if (typeof version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(version)) {
      problems.push({ path: 'version', message: 'Invalid version' });
    }
    if (!content || (content.type !== 'text' && content.type !== 'file')) {
      problems.push({ path: 'content', message: 'Invalid content' });
    }
    if (problems.length > 0) throw badRequest(problems);
    let text = content!.type === 'text' ? (content!.text ?? '') : '';
    if (content!.type === 'file' && !['text/plain', 'text/markdown'].includes(content!.mediaType ?? '')) {
      throw new ApiError(415, 'unsupported_media_type', 'Only text/plain and text/markdown files are accepted');
    }
    if (content!.type === 'file') {
      try {
        text = new TextDecoder().decode(Uint8Array.from(atob(content!.base64 ?? ''), (c) => c.charCodeAt(0)));
      } catch {
        throw badRequest([{ path: 'content.base64', message: 'Invalid base64' }]);
      }
    }
    const existing = this.ownDocs(ctx).find((d) => d.documentId === documentId);
    if (existing && existing.version === version) {
      if (existing.contentHash === hash(text)) {
        return { documentId, version, status: existing.status, skipped: true, jobId: existing.jobId };
      }
      throw new ApiError(409, 'version_conflict', 'This version already exists with different content');
    }
    const now = this.store.now();
    const jobId = uuid(this.store.rand);
    const doc: DemoDoc = {
      owner: ctx.owner,
      documentId: documentId as string,
      version: version as string,
      status: 'processing',
      chunkCount: null,
      contentChars: text.length,
      contentHash: hash(text),
      embeddingModel: null,
      chunkerVersion: 'v1',
      stale: false,
      errorCode: null,
      jobId,
      updatedAt: new Date(now).toISOString(),
      text,
      readyAt: now + 4000,
    };
    this.store.docs = [...this.store.docs.filter((d) => d !== existing), doc];
    this.store.jobs.unshift({
      owner: ctx.owner,
      value: {
        id: jobId,
        type: 'retrieval.ingest',
        status: 'queued',
        attempts: 0,
        maxAttempts: 5,
        errorCode: null,
        result: null,
        cancelRequested: false,
        payloadBytes: text.length + 180,
        correlationId: ctx.correlationId,
        customerTenantId: ctx.owner.customerTenantId,
        resourceScope: ctx.owner.resourceScope,
        createdAt: new Date(now).toISOString(),
        startedAt: null,
        finishedAt: null,
        readyAt: now + 4000,
      },
    });
    this.audit(ctx, 'document.ingest_requested', 'retrieval_document', documentId as string, {
      document_id: documentId,
      version,
    });
    return { documentId, version, status: 'processing', skipped: false, jobId };
  }

  private search(ctx: Ctx, query: string, topK: number, documentIds?: string[]): Citation[] {
    const terms = new Set(query.toLowerCase().match(/[a-z0-9]+/g) ?? []);
    const chunks: Omit<Citation, 'ref'>[] = [];
    for (const d of this.ownDocs(ctx)) {
      if (d.status !== 'ready') continue;
      if (documentIds && !documentIds.includes(d.documentId)) continue;
      const sentences = d.text.match(/[^.]+\.?/g) ?? [d.text];
      let offset = 0;
      sentences.forEach((s, i) => {
        const words = s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
        const hits = words.filter((w) => terms.has(w)).length;
        const start = d.text.indexOf(s, offset);
        offset = start + s.length;
        if (hits > 0) {
          chunks.push({
            documentId: d.documentId,
            version: d.version,
            chunkIndex: i,
            startOffset: start,
            endOffset: start + s.length,
            score: Number(Math.min(0.99, 0.55 + hits / Math.max(4, terms.size * 2)).toFixed(6)),
            text: s.trim(),
          });
        }
      });
    }
    return chunks
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((c, i) => ({ ref: i + 1, ...c }));
  }

  // Server-sent events for POST /v1/playground/stream: the same checks as invoke, then start,
  // a few deltas and done. Errors before start throw, as the API answers them with JSON.
  async stream(
    path: string,
    body: unknown,
    onEvent: (type: string, data: unknown) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (path !== '/v1/playground/stream') throw notFound();
    await this.delay(signal);
    this.store.tick();
    const ctx = this.context();
    this.need(ctx, 'ai:invoke');
    const req = body as AIRequest;
    const cap = CAPABILITIES.find((c) => c.id === req?.capability);
    if (cap?.operation !== 'chat') throw aiError(400, 'validation', 'Streaming supports chat capabilities only');
    if (req.responseFormat !== undefined && req.responseFormat.type !== 'text')
      throw aiError(400, 'validation', 'Streaming does not support structured output');
    const messages = (req.input as { messages?: RequestMessage[] } | undefined)?.messages ?? [];
    if (messages.some((m) => typeof m.content !== 'string' && m.content.some((p) => p.type !== 'text')))
      throw aiError(400, 'validation', 'Streaming does not support image or document input');
    const res = this.invoke(ctx, req);
    const emit = (e: StreamEvent) => {
      const { type, ...data } = e;
      onEvent(type, clone(data));
    };
    emit({
      type: 'start',
      requestId: res.requestId,
      correlationId: res.correlationId,
      capability: res.capability,
      model: res.model,
      ...(res.prompt && { prompt: res.prompt }),
    });
    const text = res.output.type === 'text' ? res.output.text : '';
    for (const chunk of text.match(/.{1,24}(\s|$)|.{1,24}/g) ?? []) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      emit({ type: 'delta', text: chunk });
      if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, 40));
    }
    emit({
      type: 'done',
      usage: res.usage,
      attempts: res.attempts,
      ...(res.redaction && { redaction: res.redaction }),
    });
  }

  private async delay(signal?: AbortSignal): Promise<void> {
    if (this.latencyMs <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, this.latencyMs);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  }

  private invoke(ctx: Ctx, req: AIRequest): AIResponse {
    const cap = CAPABILITIES.find((c) => c.id === req?.capability);
    if (!cap) throw aiError(400, 'validation', 'Unknown capability');
    const eff = this.effectivePolicy(ctx);
    if (req.dataClass === 'personal' && !eff.personalDataMode) {
      throw aiError(403, 'policy_denied', 'Requests containing personal data are not enabled for this product');
    }
    const modelCap = cap.operation === 'chat' ? 'chat' : 'embeddings';
    const model = req.model ?? eff.defaults[modelCap]?.modelId;
    if (!model || !eff.allowedModels.includes(model)) {
      throw aiError(403, 'policy_denied', 'The model is not allowed by policy');
    }
    const catalog = CATALOG.find((c) => c.id === model)!;
    if (!catalog.capabilities.includes(modelCap))
      throw aiError(400, 'validation', 'The model does not support this capability');
    if (req.responseFormat?.type === 'json_schema' && !catalog.capabilities.includes('structured_output')) {
      throw aiError(400, 'validation', 'The model does not support structured output');
    }
    const settings = (req.input ?? {}) as {
      temperature?: number;
      maxOutputTokens?: number;
      reasoning?: { effort: string };
    };
    const parts = ((req.input as { messages?: RequestMessage[] } | undefined)?.messages ?? []).flatMap((m) =>
      typeof m.content === 'string' ? [] : m.content,
    );
    if (parts.filter((p) => p.type !== 'text').length > 10)
      throw aiError(400, 'validation', 'Invalid input for text.generate@1 (messages)');
    for (const [type, needed, label] of [
      ['image', 'image_input', 'image'],
      ['document', 'document_input', 'document'],
    ] as const) {
      if (parts.some((p) => p.type === type) && !catalog.capabilities.includes(needed))
        throw aiError(400, 'validation', `The selected model does not support ${label} input`);
    }
    const effort = settings.reasoning?.effort;
    if (effort !== undefined && !(catalog.reasoningEfforts as readonly string[]).includes(effort)) {
      throw aiError(
        400,
        'validation',
        `The selected model does not support the reasoning effort "${effort}"; remove it`,
      );
    }
    if (settings.temperature !== undefined && catalog.unsupportedParameters.includes('temperature')) {
      throw aiError(400, 'validation', 'The selected model does not support the temperature parameter; remove it');
    }
    const provider = catalog.provider;
    const credentialOwners = [
      ctx.owner.customerTenantId,
      ...((eff.fallbackProviders as readonly string[]).includes(provider) ? [null] : []),
    ];
    const credential = this.store.credentials.find(
      (c) =>
        c.value.provider === provider &&
        c.value.status === 'active' &&
        credentialOwners.includes(c.owner.customerTenantId),
    );
    if (!credential) {
      throw aiError(422, 'credential_unavailable', 'No active credential is configured for the selected provider');
    }
    if (req.dataClass === 'personal') {
      if (catalog.zeroRetentionExcluded !== null)
        throw aiError(403, 'policy_denied', 'The selected model cannot be used with zero data retention');
      if (credential.value.zeroRetentionAttestedAt === null)
        throw aiError(
          403,
          'policy_denied',
          'The provider credential has no zero data retention attestation; confirm it on the credential first',
        );
    }
    const redact = resolveRedaction(eff.redaction, req.redaction, cap.operation);
    if (req.idempotencyKey && this.store.ledger.some((r) => r.idempotencyKey === req.idempotencyKey)) {
      throw aiError(409, 'duplicate_request', 'The idempotency key was already used');
    }

    let messages: RequestMessage[] = [];
    let promptRef: { name: string; version: number } | undefined;
    if (req.prompt) {
      const found =
        this.ownPrompts(ctx).find(
          (p) => p.value.name === req.prompt!.name && p.value.version === req.prompt!.version,
        ) ??
        this.store.prompts.find(
          (p) =>
            p.owner.customerTenantId === null &&
            p.value.name === req.prompt!.name &&
            p.value.version === req.prompt!.version,
        );
      if (!found) throw aiError(400, 'validation', 'Unknown prompt name or version');
      if (found.value.status !== 'active') throw aiError(400, 'validation', 'The prompt version is not active');
      for (const v of found.value.variables) {
        if (v.required && !req.prompt.variables[v.name]) {
          throw aiError(400, 'validation', `Missing required prompt variable: ${v.name}`);
        }
      }
      messages = found.value.messages.map((m) => ({
        ...m,
        content: m.content.replace(
          /\{\{\s*([a-z][a-z0-9_]{0,63})\s*\}\}/g,
          (_, n: string) => req.prompt!.variables[n] ?? '',
        ),
      }));
      promptRef = { name: found.value.name, version: found.value.version };
    } else if (cap.operation === 'chat') {
      const input = req.input as { messages?: RequestMessage[] } | undefined;
      if (!input?.messages?.length) throw aiError(400, 'validation', 'input.messages is required');
      messages = input.messages;
    }

    const r = this.store.rand;
    let output: AIResponse['output'];
    let inputTokens: number;
    let outputTokens: number;
    let truncated = false;
    let redaction: RedactionSummary | undefined;
    if (cap.operation === 'embedding') {
      const texts = (req.input as { texts?: string[] } | undefined)?.texts ?? [];
      if (texts.length === 0) throw aiError(400, 'validation', 'input.texts is required');
      const dims = catalog.limits.embeddingDimensions ?? 1536;
      output = {
        type: 'embeddings',
        dimensions: dims,
        vectors: texts.map((t) => {
          const rnd = mulberry32(t.length * 7919 + (t.charCodeAt(0) || 1));
          return Array.from({ length: dims }, () => Number((rnd() * 2 - 1).toFixed(6)));
        }),
      };
      inputTokens = texts.reduce((s, t) => s + Math.ceil(t.length / 4), 0);
      outputTokens = 0;
    } else {
      const texts = messages.map((m) => textOf(m.content));
      const files = messages.reduce(
        (n, m) => n + (typeof m.content === 'string' ? 0 : m.content.filter((p) => p.type !== 'text').length),
        0,
      );
      const last = textOf([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
      inputTokens = Math.ceil(texts.reduce((s, t) => s + t.length, 0) / 4) + files * 800;
      if (redact !== undefined) {
        redaction = {
          applied: true,
          engine: 'full',
          language: redact.language,
          ...(files > 0 && { documentMode: redact.documentMode }),
          entities: demoDetect(texts.join('\n'), redact.entities),
          ...(redact.restore && { restored: 0, unresolved: 0 }),
        };
      }
      if (req.responseFormat?.type === 'json_schema') {
        const value = sampleFromSchema(req.responseFormat.schema);
        output = { type: 'json', value };
        outputTokens = Math.ceil(JSON.stringify(value).length / 4);
      } else {
        let text =
          `Demo response from ${model} to ${messages.length} message(s)` +
          (files > 0 ? ` with ${files} attached file(s)` : '') +
          `. Your last message had ${last.length} characters` +
          (redaction ? ` and PII was replaced by placeholders before the model` : '') +
          `. Connect a live API to get real model output.`;
        outputTokens = Math.ceil(text.length / 4);
        if (settings.maxOutputTokens !== undefined && outputTokens > settings.maxOutputTokens) {
          text = text.slice(0, settings.maxOutputTokens * 4);
          outputTokens = settings.maxOutputTokens;
          truncated = true;
        }
        output = { type: 'text', text };
      }
    }
    const reasoningTokens = effort === undefined ? undefined : { low: 64, medium: 256, high: 1024 }[effort];
    const usage = {
      source: 'provider_reported' as const,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      ...(reasoningTokens !== undefined && { reasoningTokens }),
    };
    const durationMs = 300 + Math.floor(r() * 900);
    const now = new Date(this.store.now());
    const requestId = uuid(r);
    const attempts = [
      {
        attemptNumber: 1,
        modelId: model,
        outcome: 'success',
        durationMs,
        usage,
        providerRequestId: `req_${uuid(r).slice(0, 12)}`,
      },
    ];
    this.store.ledger.unshift({
      id: requestId,
      correlationId: ctx.correlationId,
      status: 'succeeded',
      errorCode: null,
      capability: { id: cap.id, version: cap.version },
      prompt: promptRef ?? null,
      model,
      provider,
      credentialMode: 'customer_byok',
      payer: 'provider_direct',
      customerTenantId: ctx.owner.customerTenantId,
      resourceScope: ctx.owner.resourceScope,
      actorId: ctx.actorId,
      attemptCount: 1,
      usage,
      cost: null,
      latencyMs: durationMs,
      personalData: req.dataClass === 'personal',
      redaction: redaction ? { entities: redaction.entities } : null,
      units: null,
      billingPeriod: now.toISOString().slice(0, 7),
      startedAt: now.toISOString(),
      completedAt: new Date(now.getTime() + durationMs).toISOString(),
      attempts: attempts.map((a) => ({
        attemptNumber: a.attemptNumber,
        model: a.modelId,
        provider,
        outcome: a.outcome,
        durationMs: a.durationMs,
        usage: a.usage,
        providerRequestId: a.providerRequestId,
        startedAt: now.toISOString(),
      })),
      idempotencyKey: req.idempotencyKey ?? null,
    });
    return {
      requestId,
      correlationId: ctx.correlationId,
      capability: { id: cap.id, version: cap.version },
      model: { id: model, provider },
      ...(promptRef && { prompt: promptRef }),
      output,
      ...(cap.operation === 'chat' && { finishReason: truncated ? ('length' as const) : ('stop' as const) }),
      truncated,
      usage,
      attempts,
      ...(redaction && { redaction }),
    };
  }

  private webSearch(ctx: Ctx, req: WebSearchRequest): WebSearchResponse {
    if (this.effectivePolicy(ctx).redaction.mode === 'required')
      throw aiError(422, 'redaction_unsupported', 'This product requires PII redaction');
    const results = WEB_PAGES.filter(
      (p) => !req.includeDomains || req.includeDomains.some((d) => new URL(p.url).hostname.endsWith(d)),
    )
      .slice(0, req.maxResults ?? 10)
      .map((p) => ({ url: p.url, title: p.title, snippet: p.snippet, publishedDate: null }));
    this.recordWeb(ctx, 'web.search', { searches: 1, results: results.length });
    return { provider: req.provider ?? 'brave', results, ignoredOptions: req.language ? ['language'] : [] };
  }

  private webFetch(ctx: Ctx, urls: readonly string[]): WebPage[] {
    const pages = urls.map((url): WebPage => {
      const page = WEB_PAGES.find((p) => p.url === url);
      const ok = page?.text !== undefined;
      return {
        url,
        outcome: ok ? 'ok' : page ? 'login_required' : 'not_found',
        finalUrl: url,
        httpStatus: ok ? 200 : page ? 401 : 404,
        contentType: ok ? 'text/html' : null,
        fetchedAt: new Date(this.store.now()).toISOString(),
        title: ok ? page.title : null,
        text: page?.text ?? null,
        truncated: false,
        sha256: page?.text === undefined ? null : hash(page.text),
        links: ok
          ? [
              { url: 'https://www.example.com/contact', text: 'Contact' },
              { url: 'javascript:alert(1)', text: 'Unsafe' },
            ]
          : [],
        linksTruncated: false,
      };
    });
    this.recordWeb(ctx, 'web.fetch', { pages: pages.length, pages_ok: pages.filter((p) => p.outcome === 'ok').length });
    return pages;
  }

  private recordWeb(ctx: Ctx, capability: string, units: Record<string, number>): void {
    const now = new Date(this.store.now()).toISOString();
    this.store.ledger.unshift({
      id: uuid(this.store.rand),
      correlationId: ctx.correlationId,
      status: 'succeeded',
      errorCode: null,
      capability: { id: capability, version: 1 },
      prompt: null,
      model: null,
      provider: capability === 'web.search' ? 'brave' : null,
      credentialMode: capability === 'web.search' ? 'customer_byok' : null,
      payer: capability === 'web.search' ? 'provider_direct' : null,
      customerTenantId: ctx.owner.customerTenantId,
      resourceScope: ctx.owner.resourceScope,
      actorId: ctx.actorId,
      attemptCount: capability === 'web.search' ? 1 : 0,
      usage: { source: 'unavailable' },
      cost: null,
      latencyMs: 420,
      personalData: false,
      redaction: null,
      units,
      billingPeriod: now.slice(0, 7),
      startedAt: now,
      completedAt: now,
      attempts: [],
      idempotencyKey: null,
    });
  }
}

function textOf(content: RequestMessage['content']): string {
  return typeof content === 'string' ? content : content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
}

// Mirrors resolveRedaction in src/data-plane/core/redaction/settings.ts.
function resolveRedaction(policy: RedactionPolicy, request: AIRequest['redaction'], operation: string) {
  if (request === undefined && policy.mode !== 'required') return undefined;
  if (request !== undefined && !request.enabled) {
    if (policy.mode === 'required')
      throw aiError(403, 'policy_denied', 'This product requires PII redaction; it cannot be turned off per request');
    return undefined;
  }
  if (policy.mode === 'off') throw aiError(403, 'policy_denied', 'PII redaction is not enabled for this product');
  if (operation !== 'chat')
    throw aiError(400, 'redaction_unsupported', 'PII redaction is not available for this capability');
  const allowed: string[] = [
    ...(policy.entities ?? DEFAULT_REDACTION_ENTITIES),
    ...policy.customPatterns.map((p) => `CUSTOM_${p.name}`),
  ];
  let entities = allowed;
  if (request?.entities !== undefined) {
    if (policy.mode === 'required')
      throw aiError(
        403,
        'policy_denied',
        'This product requires its full redaction policy; entities cannot be narrowed',
      );
    const outside = request.entities.filter((e) => !allowed.includes(e));
    if (outside.length > 0)
      throw aiError(
        403,
        'policy_denied',
        `Entity types not enabled by the redaction policy: ${[...new Set(outside)].sort().join(', ')}`,
      );
    entities = [...new Set(request.entities)];
  }
  const documentMode = request?.documentMode ?? policy.documentModes[0]!;
  if (!policy.documentModes.includes(documentMode))
    throw aiError(403, 'policy_denied', `The redaction policy does not allow document mode "${documentMode}"`);
  return { entities, language: request?.language ?? policy.language, documentMode, restore: request?.restore ?? false };
}

// Demo detection: e-mail addresses, phone numbers and capitalised name pairs. Counts only.
function demoDetect(text: string, entities: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  const count = (type: string, re: RegExp) => {
    if (!entities.includes(type)) return;
    const n = new Set(text.match(re) ?? []).size;
    if (n > 0) counts[type] = n;
  };
  count('EMAIL', /[\w.+-]+@[\w-]+\.[\w.-]+/g);
  count('PHONE', /\+?\d[\d ()-]{7,}\d/g);
  count('PERSON', /\b[A-Z][a-z]+ [A-Z][a-z]+\b/g);
  return counts;
}

// Mirrors the redaction policy schema in src/ai/contracts/redaction.ts.
function checkRedactionPolicy(p: RedactionPolicy): { path: string; message: string }[] {
  const problems: { path: string; message: string }[] = [];
  if (!(REDACTION_POLICY_MODES as readonly string[]).includes(p.mode))
    problems.push({ path: 'redaction.mode', message: 'Invalid option' });
  if (
    p.entities !== null &&
    (p.entities.length === 0 || p.entities.some((e) => !(REDACTION_ENTITY_TYPES as readonly string[]).includes(e)))
  )
    problems.push({ path: 'redaction.entities', message: 'Invalid option' });
  if (!(REDACTION_LANGUAGES as readonly string[]).includes(p.language))
    problems.push({ path: 'redaction.language', message: 'Invalid option' });
  if (
    p.documentModes.length === 0 ||
    new Set(p.documentModes).size !== p.documentModes.length ||
    p.documentModes.some((m) => !(REDACTION_DOCUMENT_MODES as readonly string[]).includes(m))
  )
    problems.push({ path: 'redaction.documentModes', message: 'must list text and/or image once each' });
  p.customPatterns.forEach((c, i) => {
    if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(c.name))
      problems.push({
        path: `redaction.customPatterns.${i}.name`,
        message: 'must be upper case letters, digits and _',
      });
    try {
      new RegExp(c.pattern, 'u');
    } catch {
      problems.push({ path: `redaction.customPatterns.${i}.pattern`, message: 'must be a valid regular expression' });
    }
  });
  if (new Set(p.customPatterns.map((c) => c.name)).size !== p.customPatterns.length)
    problems.push({ path: 'redaction.customPatterns', message: 'pattern names must be unique' });
  return problems;
}

// Builds a plausible value for a JSON schema (demo output only).
export function sampleFromSchema(schema: unknown, depth = 0): unknown {
  if (typeof schema !== 'object' || schema === null || depth > 5) return null;
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s['enum']) && s['enum'].length > 0) return s['enum'][0];
  switch (s['type']) {
    case 'object': {
      const props = (s['properties'] ?? {}) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, sampleFromSchema(v, depth + 1)]));
    }
    case 'array':
      return [sampleFromSchema(s['items'], depth + 1)];
    case 'string':
      return 'example';
    case 'number':
    case 'integer':
      return 1;
    case 'boolean':
      return true;
    default:
      return null;
  }
}

const WEB_PAGES: readonly { url: string; title: string; snippet: string; text?: string }[] = [
  {
    url: 'https://www.example.com/refunds',
    title: 'Refund policy',
    snippet: 'How refunds work and how long they take.',
    text: '# Refund policy\n\nRefunds are paid within 14 days.',
  },
  {
    url: 'https://members.example.org/refunds',
    title: 'Member refunds',
    snippet: 'Sign in to see refund terms for members.',
  },
];
