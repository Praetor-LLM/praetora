import { type Api } from './client';
import type {
  AIRequest,
  AIResponse,
  AnswerResponse,
  AuditEvent,
  BillingPolicy,
  BillingPolicyView,
  ByokProvider,
  CapabilitySummary,
  ContextResponse,
  Credential,
  GroupBy,
  IngestRequest,
  IngestResponse,
  Job,
  LedgerRequest,
  LedgerRequestDetail,
  ModelPolicy,
  ModelPolicyView,
  ModelSummary,
  PromptVersion,
  PromptVersionInput,
  QueryResponse,
  QuotaLimits,
  QuotaStatus,
  QuotaWindow,
  RetrievalDocument,
  StreamEvent,
  UsageSummary,
  WebAnswerRequest,
  WebAnswerResponse,
  WebFetchRequest,
  WebFetchResponse,
  WebSearchRequest,
  WebSearchResponse,
} from './types';

// One typed function per public /v1 route. Paths and bodies match the controllers in src/.

const enc = encodeURIComponent;

function page(params: { limit?: number; before?: string }): string {
  const q = new URLSearchParams();
  if (params.limit !== undefined) q.set('limit', String(params.limit));
  if (params.before !== undefined) q.set('before', params.before);
  const s = q.toString();
  return s === '' ? '' : `?${s}`;
}

export const endpoints = {
  context: (api: Api) => api.request<ContextResponse>('GET', '/v1/context'),

  capabilities: (api: Api) => api.request<{ capabilities: CapabilitySummary[] }>('GET', '/v1/capabilities'),
  invoke: (api: Api, body: AIRequest, signal?: AbortSignal) =>
    api.request<AIResponse>('POST', '/v1/playground/invoke', body, signal),
  // Server-sent events (ADR 0023): start, deltas, then done or error.
  stream: (api: Api, body: AIRequest, onEvent: (event: StreamEvent) => void, signal?: AbortSignal) =>
    api.stream(
      '/v1/playground/stream',
      body,
      (type, data) => onEvent({ ...(data as object), type } as StreamEvent),
      signal,
    ),

  models: (api: Api) => api.request<{ models: ModelSummary[]; catalogVersion: string }>('GET', '/v1/models'),
  modelPolicy: (api: Api) => api.request<ModelPolicyView>('GET', '/v1/model-policy'),
  putModelPolicy: (api: Api, policy: ModelPolicy) => api.request<ModelPolicyView>('PUT', '/v1/model-policy', policy),

  credentials: (api: Api) => api.request<{ credentials: Credential[] }>('GET', '/v1/credentials'),
  credential: (api: Api, id: string) => api.request<Credential>('GET', `/v1/credentials/${enc(id)}`),
  createCredential: (api: Api, body: { provider: ByokProvider; apiKey: string; defaultModel?: string }) =>
    api.request<Credential>('POST', '/v1/credentials', body),
  rotateCredential: (api: Api, id: string, apiKey: string) =>
    api.request<Credential>('POST', `/v1/credentials/${enc(id)}/rotate`, { apiKey }),
  // The owner confirms zero data retention on the provider account (ADR 0027).
  attestZeroRetention: (api: Api, id: string) =>
    api.request<Credential>('POST', `/v1/credentials/${enc(id)}/zero-retention-attestation`, { confirm: true }),
  revokeZeroRetention: (api: Api, id: string) =>
    api.request<Credential>('DELETE', `/v1/credentials/${enc(id)}/zero-retention-attestation`),
  disableCredential: (api: Api, id: string) => api.request<Credential>('POST', `/v1/credentials/${enc(id)}/disable`),
  enableCredential: (api: Api, id: string) => api.request<Credential>('POST', `/v1/credentials/${enc(id)}/enable`),
  deleteCredential: (api: Api, id: string) => api.request<void>('DELETE', `/v1/credentials/${enc(id)}`),

  prompts: (api: Api) => api.request<{ prompts: PromptVersion[] }>('GET', '/v1/prompts'),
  promptVersions: (api: Api, name: string) =>
    api.request<{ versions: PromptVersion[] }>('GET', `/v1/prompts/${enc(name)}/versions`),
  promptVersion: (api: Api, name: string, version: number) =>
    api.request<PromptVersion>('GET', `/v1/prompts/${enc(name)}/versions/${version}`),
  createPrompt: (api: Api, body: PromptVersionInput) => api.request<PromptVersion>('POST', '/v1/prompts', body),
  activatePrompt: (api: Api, name: string, version: number) =>
    api.request<PromptVersion>('POST', `/v1/prompts/${enc(name)}/versions/${version}/activate`),
  retirePrompt: (api: Api, name: string, version: number) =>
    api.request<PromptVersion>('POST', `/v1/prompts/${enc(name)}/versions/${version}/retire`),

  documents: (api: Api) => api.request<{ documents: RetrievalDocument[] }>('GET', '/v1/retrieval/documents'),
  document: (api: Api, id: string) => api.request<RetrievalDocument>('GET', `/v1/retrieval/documents/${enc(id)}`),
  ingest: (api: Api, body: IngestRequest) => api.request<IngestResponse>('POST', '/v1/retrieval/documents', body),
  deleteDocument: (api: Api, id: string) => api.request<void>('DELETE', `/v1/retrieval/documents/${enc(id)}`),
  query: (api: Api, body: { query: string; topK: number; documentIds?: string[] }, signal?: AbortSignal) =>
    api.request<QueryResponse>('POST', '/v1/retrieval/query', body, signal),
  answer: (
    api: Api,
    body: { question: string; topK: number; model?: string; documentIds?: string[] },
    signal?: AbortSignal,
  ) => api.request<AnswerResponse>('POST', '/v1/retrieval/answer', body, signal),

  webSearch: (api: Api, body: WebSearchRequest, signal?: AbortSignal) =>
    api.request<WebSearchResponse>('POST', '/v1/web/search', body, signal),
  webFetch: (api: Api, body: WebFetchRequest, signal?: AbortSignal) =>
    api.request<WebFetchResponse>('POST', '/v1/web/fetch', body, signal),
  webAnswer: (api: Api, body: WebAnswerRequest, signal?: AbortSignal) =>
    api.request<WebAnswerResponse>('POST', '/v1/web/answer', body, signal),

  jobs: (api: Api, p: { limit?: number; before?: string } = {}) =>
    api.request<{ jobs: Job[] }>('GET', `/v1/jobs${page(p)}`),
  job: (api: Api, id: string) => api.request<Job>('GET', `/v1/jobs/${enc(id)}`),
  cancelJob: (api: Api, id: string) => api.request<Job>('POST', `/v1/jobs/${enc(id)}/cancel`),

  usageSummary: (
    api: Api,
    q: { from: string; to: string; groupBy?: readonly GroupBy[]; customerTenantId?: string },
  ) => {
    const params = new URLSearchParams({ from: q.from, to: q.to });
    if (q.groupBy && q.groupBy.length > 0) params.set('groupBy', q.groupBy.join(','));
    if (q.customerTenantId) params.set('customerTenantId', q.customerTenantId);
    return api.request<UsageSummary>('GET', `/v1/usage/summary?${params.toString()}`);
  },
  usageRequests: (api: Api, p: { limit?: number; before?: string } = {}) =>
    api.request<{ requests: LedgerRequest[] }>('GET', `/v1/usage/requests${page(p)}`),
  usageRequest: (api: Api, id: string) => api.request<LedgerRequestDetail>('GET', `/v1/usage/requests/${enc(id)}`),

  quotas: (api: Api) => api.request<{ quotas: QuotaStatus[] }>('GET', '/v1/quotas'),
  putQuota: (api: Api, window: QuotaWindow, limits: QuotaLimits) =>
    api.request<{ quotas: QuotaStatus[] }>('PUT', `/v1/quotas/${window}`, limits),

  billingPolicy: (api: Api) => api.request<BillingPolicyView>('GET', '/v1/billing-policy'),
  putBillingPolicy: (api: Api, policy: BillingPolicy) =>
    api.request<BillingPolicyView>('PUT', '/v1/billing-policy', policy),

  auditEvents: (api: Api, p: { limit?: number; before?: string } = {}) =>
    api.request<{ events: AuditEvent[] }>('GET', `/v1/audit-events${page(p)}`),
};
