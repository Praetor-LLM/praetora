import { randomUUID } from 'node:crypto';
import { type DataPlaneContext } from '../../src/data-plane/core/access.js';
import {
  type AdmissionRequest,
  type AdmissionResult,
  type Consumption,
  type UsageLedger,
} from '../../src/data-plane/core/ports.js';
import { DEFAULT_REDACTION_POLICY } from '../../src/ai/contracts/index.js';
import { SNAPSHOT_VERSION, type ScopeSnapshot } from '../../src/data-plane/contracts/policy-snapshot.js';
import { type QuotaWindow, recordTokens, type UsageRecord } from '../../src/data-plane/contracts/usage-record.js';

type Capability = 'chat' | 'embeddings' | 'structured_output' | 'image_input' | 'document_input';

// A catalog model served by FakeGatewayAdapter; the name selects its behaviour.
export function fakeModel(name: string, capabilities: Capability[] = ['chat', 'embeddings', 'structured_output']) {
  return {
    id: `fake/${name}`,
    provider: 'fake',
    capabilities,
    status: 'active' as const,
    limits: { embeddingDimensions: 8 },
  };
}

// A compiled scope snapshot with the fake provider credentialed and `echo` as default.
export function scopeSnapshot(over: Partial<ScopeSnapshot> = {}): ScopeSnapshot {
  const catalog = over.catalog ?? [fakeModel('echo')];
  return {
    snapshotVersion: SNAPSHOT_VERSION,
    organization: { id: 'default', revision: 1 },
    kind: 'scope',
    productTenantId: 'p1',
    customerTenantId: 'cust-a',
    active: true,
    catalogVersion: 'test',
    catalog,
    allowedModelIds: catalog.map((m) => m.id),
    defaults: { chat: catalog[0]?.id, embeddings: catalog[0]?.id },
    fallbacks: {},
    credentials: {
      fake: {
        credentialId: 'cred-1',
        mode: 'customer_byok',
        owner: { productTenantId: 'p1', customerTenantId: 'cust-a' },
        gatewayReference: 'opaque-gateway-ref-123',
        rotatedAt: null,
        zeroRetentionAttested: false,
      },
    },
    quotas: [],
    payers: { customer_byok: 'provider_direct', platform_managed: 'product_tenant' },
    prompts: {},
    personalDataMode: false,
    redaction: DEFAULT_REDACTION_POLICY,
    ...over,
  };
}

export function dataPlaneContext(over: Partial<DataPlaneContext> = {}): DataPlaneContext {
  return {
    productTenantId: 'p1',
    customerTenantId: 'cust-a',
    resourceScope: null,
    scopes: ['ai:invoke'],
    correlationId: 'corr-123',
    environment: 'test',
    apiKeyId: 'a'.repeat(24),
    actorId: 'user-7',
    ...over,
  };
}

// UsageLedger kept in memory: records are visible immediately, consumption sums them.
export class InMemoryUsageLedger implements UsageLedger {
  canDispatch() {
    return Promise.resolve(true);
  }
  readonly records: UsageRecord[] = [];
  readonly claims = new Map<string, { requestId: string; requestHash: string }>();
  full = false;

  record(record: UsageRecord): void {
    this.records.push(record);
  }

  canRecord(): boolean {
    return !this.full;
  }

  consumption(productTenantId: string, customerTenantId: string | null, _window: QuotaWindow): Promise<Consumption> {
    const mine = this.records.filter(
      (r) =>
        r.productTenantId === productTenantId && (customerTenantId === null || r.customerTenantId === customerTenantId),
    );
    return Promise.resolve({
      requests: mine.length,
      tokens: mine.reduce((sum, r) => sum + recordTokens(r), 0),
    });
  }

  // Live leases by request ID, and every admission/renewal, for assertions.
  readonly leases = new Map<string, { productTenantId: string; customerKey: string; ttlMs: number }>();
  readonly renewals: { requestId: string; ttlMs: number }[] = [];

  admit(request: AdmissionRequest): Promise<AdmissionResult> {
    const customerKey = request.customerTenantId ?? '';
    const productLimit = request.concurrency.product;
    const customerLimit = request.customerTenantId === null ? null : request.concurrency.customer;
    const live = [...this.leases.values()].filter((l) => l.productTenantId === request.productTenantId);
    if (productLimit !== null && live.length >= productLimit) {
      return Promise.resolve({ admitted: false, reason: 'concurrency', level: 'product' });
    }
    if (customerLimit !== null && live.filter((l) => l.customerKey === customerKey).length >= customerLimit) {
      return Promise.resolve({ admitted: false, reason: 'concurrency', level: 'customer' });
    }
    const claim = request.idempotency;
    if (claim !== null) {
      const key = JSON.stringify([
        request.productTenantId,
        request.customerTenantId,
        claim.resourceScope,
        claim.idempotencyKey,
      ]);
      const existing = this.claims.get(key);
      if (existing !== undefined) {
        return Promise.resolve({
          admitted: false,
          reason: 'duplicate',
          requestId: existing.requestId,
          sameRequest: existing.requestHash === claim.requestHash,
        });
      }
      this.claims.set(key, { requestId: request.requestId, requestHash: claim.requestHash });
    }
    const leased = productLimit !== null || customerLimit !== null;
    if (leased) {
      this.leases.set(request.requestId, {
        productTenantId: request.productTenantId,
        customerKey,
        ttlMs: request.leaseTtlMs,
      });
    }
    return Promise.resolve({ admitted: true, leased });
  }

  releaseLease(requestId: string): Promise<void> {
    this.leases.delete(requestId);
    return Promise.resolve();
  }

  renewLease(requestId: string, ttlMs: number): Promise<void> {
    this.renewals.push({ requestId, ttlMs });
    return Promise.resolve();
  }
}

type AttemptRecord = UsageRecord['attempts'][number];

export function usageAttempt(n: number, over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    attemptNumber: n,
    modelId: 'openai/gpt-4o-mini',
    provider: 'openai',
    credentialId: 'cred-1',
    outcome: 'success',
    durationMs: 10,
    usageSource: 'provider_reported',
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    cachedInputTokens: null,
    providerRequestId: null,
    startedAt: new Date(),
    ...over,
  };
}

// A finished, successful request record as the engine emits it.
export function usageRecord(over: Partial<UsageRecord> = {}): UsageRecord {
  const startedAt = new Date();
  return {
    recordVersion: 1,
    id: randomUUID(),
    productTenantId: 'p1',
    customerTenantId: 'cust-a',
    resourceType: null,
    resourceId: null,
    actorId: null,
    apiKeyId: 'a'.repeat(24),
    correlationId: 'corr',
    idempotencyKey: null,
    requestHash: 'h'.repeat(64),
    capability: 'text.generate',
    capabilityVersion: 1,
    promptName: null,
    promptVersion: null,
    environment: 'test',
    billingPeriod: startedAt.toISOString().slice(0, 7),
    status: 'succeeded',
    errorCode: null,
    modelId: 'openai/gpt-4o-mini',
    provider: 'openai',
    credentialId: 'cred-1',
    credentialMode: 'customer_byok',
    credentialOwnerCustomerId: 'cust-a',
    payer: 'provider_direct',
    usageSource: 'provider_reported',
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    latencyMs: 20,
    startedAt,
    completedAt: startedAt,
    rejectedCredentialId: null,
    rejectedCredentialOwnerCustomerId: null,
    attempts: [usageAttempt(1)],
    ...over,
  };
}
