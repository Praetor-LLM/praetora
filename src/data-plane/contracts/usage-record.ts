import { z } from 'zod';

// Usage ledger record contract (ADR 0023, docs/contracts/usage-ledger.md).
//
// The data plane emits one record per finished logical request (succeeded or failed), with every
// provider attempt it made. The writer appends it to `ai_requests` + `ai_attempts` (one row each,
// columns named as the fields in snake_case) and adds it to `usage_counters`. Rows are never
// updated afterwards; billing and reports only read them.
//
// Records never carry prompts, inputs, outputs, provider error bodies or secrets.
// Compatibility: a new optional field is compatible; anything else needs a new recordVersion.
export const USAGE_RECORD_VERSION = 1;

const usageSource = z.enum(['provider_reported', 'gateway_reported', 'platform_estimate', 'unavailable']);
const count = z.number().int().nonnegative().nullable();
const id = z.string().min(1).max(128);

export const usageAttemptSchema = z.strictObject({
  attemptNumber: z.number().int().positive(),
  modelId: z.string().min(1),
  provider: z.string().min(1),
  credentialId: z.string().min(1),
  // 'success' or an AI error code.
  outcome: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  usageSource,
  inputTokens: count,
  outputTokens: count,
  totalTokens: count,
  cachedInputTokens: count,
  providerRequestId: z.string().max(256).nullable(),
  startedAt: z.date(),
});

export const usageRecordSchema = z.strictObject({
  recordVersion: z.literal(USAGE_RECORD_VERSION),
  id: z.uuid(),
  productTenantId: id,
  customerTenantId: id.nullable(),
  resourceType: z.string().nullable(),
  resourceId: z.string().nullable(),
  actorId: z.string().nullable(),
  apiKeyId: z.string().nullable(),
  correlationId: z.string().min(1).max(128),
  idempotencyKey: z.string().nullable(),
  // SHA-256 of the canonical request body; the body itself is never recorded.
  requestHash: z.string().regex(/^[0-9a-f]{64}$/),
  capability: z.string(),
  capabilityVersion: z.number().int().positive(),
  promptName: z.string().nullable(),
  promptVersion: z.number().int().positive().nullable(),
  // The caller marked the request as containing personal data (ADR 0027). Absent means false.
  personalData: z.boolean().optional(),
  // PII redaction before the gateway (ADR 0029): entity counts by type. Absent: not redacted.
  redaction: z
    .strictObject({
      engine: z.enum(['full', 'rules']),
      entities: z.record(z.string().max(64), z.number().int().min(0)),
    })
    .optional(),
  // What a web capability did (ADR 0032), e.g. {"pages": 3, "pages_ok": 2}. Counts only, never
  // queries, URLs or text. Absent for model calls.
  unitCounts: z.record(z.string().regex(/^[a-z_]{1,32}$/), z.number().int().nonnegative()).optional(),
  environment: z.string(),
  // UTC calendar month of startedAt, "YYYY-MM".
  billingPeriod: z.string().regex(/^[0-9]{4}-[0-9]{2}$/),
  status: z.enum(['succeeded', 'failed']),
  errorCode: z.string().nullable(),
  modelId: z.string().nullable(),
  provider: z.string().nullable(),
  credentialId: z.string().nullable(),
  credentialMode: z.enum(['customer_byok', 'platform_managed']).nullable(),
  credentialOwnerCustomerId: z.string().nullable(),
  payer: z.enum(['provider_direct', 'product_tenant', 'customer_tenant', 'platform']).nullable(),
  // Usage of the successful attempt (unavailable for failed requests); attempts carry their own.
  usageSource,
  inputTokens: count,
  outputTokens: count,
  totalTokens: count,
  latencyMs: z.number().int().nonnegative(),
  startedAt: z.date(),
  completedAt: z.date(),
  // The provider rejected this credential and the request gave up on it (control plane marks it
  // invalid unless it was rotated since).
  rejectedCredentialId: z.string().nullable(),
  rejectedCredentialOwnerCustomerId: z.string().nullable(),
  attempts: z.array(usageAttemptSchema),
});

export type UsageRecord = z.infer<typeof usageRecordSchema>;
export type UsageAttemptRecord = z.infer<typeof usageAttemptSchema>;

// Tokens a record counts toward quotas: every attempt's total (input + output when no total was
// reported), so retries and failed attempts that consumed tokens are not free.
export function recordTokens(record: UsageRecord): number {
  return record.attempts.reduce((n, a) => n + (a.totalTokens ?? (a.inputTokens ?? 0) + (a.outputTokens ?? 0)), 0);
}

// Notified by the writer after a flush that contained credential rejections; payload {"v":1}.
export const USAGE_FLUSHED_CHANNEL = 'praetor_usage_flushed';

export type QuotaWindow = 'day' | 'month';

// UTC calendar day or month containing `now`: [start, end).
export function quotaWindowBounds(window: QuotaWindow, now: Date): [Date, Date] {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  if (window === 'month') return [new Date(Date.UTC(y, m, 1)), new Date(Date.UTC(y, m + 1, 1))];
  const d = now.getUTCDate();
  return [new Date(Date.UTC(y, m, d)), new Date(Date.UTC(y, m, d + 1))];
}

// UTC calendar month, e.g. "2026-10".
export function billingPeriod(at: Date): string {
  return at.toISOString().slice(0, 7);
}

// Canonical SHA-256 of a request body (object keys sorted, undefined dropped), for detecting an
// idempotency key reused with a different request. Content is hashed, never stored.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}
