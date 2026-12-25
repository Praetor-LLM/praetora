import type { GatewayInvocation, GatewayResult, GatewayStreamChunk } from '../../gateway/index.js';
import { type ApiKeySnapshot, type ScopeSnapshot } from '../contracts/policy-snapshot.js';
import { type QuotaWindow, type UsageRecord } from '../contracts/usage-record.js';

// The data plane's only three dependencies (ADR 0023). The core (this directory) sees nothing
// else of the platform: no management modules, no tables, no Nest. Adapters implement the ports
// over Postgres and the gateway; a Go data plane would implement the same three.

// 1. Policy snapshots compiled by the control plane.
export interface PolicySnapshotReader {
  // undefined: no such key. Throws SnapshotUnavailableError when the document exists but is being
  // recompiled for longer than the reader waits, or the store cannot be read.
  apiKey(keyId: string): Promise<ApiKeySnapshot | undefined>;
  // undefined: no such product/customer.
  scope(productTenantId: string, customerTenantId: string | null): Promise<ScopeSnapshot | undefined>;
}

// 2. The AI gateway (Portkey or LiteLLM in production, the fake in tests).
export interface GatewayClient {
  invoke(invocation: GatewayInvocation, signal: AbortSignal): Promise<GatewayResult>;
  stream(invocation: GatewayInvocation, signal: AbortSignal): AsyncIterable<GatewayStreamChunk>;
}

// 3. The usage ledger, write-mostly.
export interface DispatchPolicy {
  readonly organization: ScopeSnapshot['organization'];
  readonly platformFunded: boolean;
  readonly firstAttempt: boolean;
}
export interface UsageLedger {
  // Enqueues a finished request for the batched writer. Never waits for the database and never
  // drops an admitted request's record.
  record(record: UsageRecord): void;
  // Admission control: false when the queue is over its limit (the database is behind). The
  // engine then refuses new requests with UsageBackpressureError before calling any provider.
  canRecord(): boolean;
  // A live hold check immediately before every dispatch, including retries.
  canDispatch(productId: string, keyId: string | null, policy: DispatchPolicy): Promise<boolean | 'limit' | 'stale'>;
  // Consumption in a quota window: stored counters plus records not yet flushed. Cached briefly.
  consumption(productTenantId: string, customerTenantId: string | null, window: QuotaWindow): Promise<Consumption>;
  // Admission writes, the only synchronous ones and only when they apply: takes a concurrency lease
  // when the scope has a concurrency limit, and claims the idempotency key when the request has
  // one, in one transaction. Nothing is written when the request is refused.
  admit(request: AdmissionRequest): Promise<AdmissionResult>;
  // Ends a lease taken by admit(). Never throws: a lease that cannot be deleted expires.
  releaseLease(requestId: string): Promise<void>;
  // Moves a running request's lease expiry to ttlMs from now (database clock). Never throws.
  renewLease(requestId: string, ttlMs: number): Promise<void>;
}

export interface Consumption {
  readonly requests: number;
  readonly tokens: number;
}

export interface AdmissionRequest {
  readonly requestId: string;
  readonly productTenantId: string;
  readonly customerTenantId: string | null;
  // Concurrency limits of the scope's levels; null for a level without one. Both null: no lease.
  readonly concurrency: { readonly product: number | null; readonly customer: number | null };
  // Lease lifetime from now, on the database clock.
  readonly leaseTtlMs: number;
  readonly idempotency: IdempotencyClaim | null;
}

export interface IdempotencyClaim {
  readonly resourceScope: { readonly type: string; readonly id: string } | null;
  readonly idempotencyKey: string;
  readonly requestHash: string;
}

export type AdmissionResult =
  | { readonly admitted: true; readonly leased: boolean }
  | { readonly admitted: false; readonly reason: 'concurrency'; readonly level: 'product' | 'customer' }
  | {
      readonly admitted: false;
      readonly reason: 'duplicate';
      readonly requestId: string;
      readonly sameRequest: boolean;
    };

export class SnapshotUnavailableError extends Error {
  constructor(message = 'Policy snapshot is not available') {
    super(message);
    this.name = 'SnapshotUnavailableError';
  }
}

// The usage queue is full (the database is behind). Retryable 503; nothing was sent upstream.
export class UsageBackpressureError extends Error {
  constructor() {
    super('Usage queue is full');
    this.name = 'UsageBackpressureError';
  }
}

// 4. The PII detector (ADR 0029): the redactor sidecar in production, a fake in tests. Optional:
// without one, redaction falls back to in-process rules where they cover every requested type.
// It returns positions and types only; placeholders and the mapping stay in the engine.
export interface PiiDetector {
  analyzeTexts(request: TextAnalysisRequest, signal: AbortSignal): Promise<DetectedSpanResult[][]>;
  analyzeDocument(request: DocumentAnalysisRequest, signal: AbortSignal): Promise<DocumentPageResult[]>;
}

export interface AnalysisSettings {
  readonly language: string;
  readonly entities: readonly string[];
  readonly customPatterns: readonly { name: string; pattern: string; score: number }[];
  readonly scoreThreshold: number;
}

export interface TextAnalysisRequest extends AnalysisSettings {
  readonly texts: readonly string[];
}

export interface DocumentAnalysisRequest extends AnalysisSettings {
  readonly mediaType: string;
  readonly data: string;
  readonly mode: 'text' | 'image';
  readonly maxPages: number;
}

export interface DetectedSpanResult {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly score: number;
}

export interface DocumentPageResult {
  // Mean OCR word confidence (0-100); null when no words were recognized.
  readonly confidence: number | null;
  readonly words: number;
  readonly spans: readonly DetectedSpanResult[];
  // Text mode: the OCR text the spans refer to.
  readonly text?: string | undefined;
  // Image mode: the page with detected words masked.
  readonly image?: { readonly mediaType: 'image/png'; readonly data: string } | undefined;
}

// Why detection did not complete. `unavailable`: the service could not be reached or answered
// with a server error (rules may stand in). `unsupported`: the content or settings cannot be
// handled (language, unreadable document, page count, pattern). `failed`: detection started and
// did not finish (a timeout inside the detector, OCR failure).
export class PiiDetectorError extends Error {
  constructor(
    readonly kind: 'unavailable' | 'unsupported' | 'failed',
    readonly reason: string,
  ) {
    super(`PII detector ${kind}: ${reason}`);
    this.name = 'PiiDetectorError';
  }
}
