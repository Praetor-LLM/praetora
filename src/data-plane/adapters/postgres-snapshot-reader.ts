import { platformMetrics } from '../../observability/telemetry/telemetry.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq, sql } from 'drizzle-orm';
import { type DatabaseConnection } from '../../database/index.js';
import {
  type ApiKeySnapshot,
  apiKeySnapshotSchema,
  CONFIG_CHANGED_CHANNEL,
  type ScopeSnapshot,
  scopeSnapshotKey,
  scopeSnapshotSchema,
  SNAPSHOT_VERSION,
  snapshotNotificationSchema,
  SNAPSHOTS_CHANNEL,
} from '../contracts/policy-snapshot.js';
import { type PolicySnapshotReader, SnapshotUnavailableError } from '../core/ports.js';
import { policySnapshotDirty, policySnapshots } from '../data-plane.schema.js';

export interface SnapshotReaderOptions {
  // How long a loaded document is reused without asking Postgres again.
  readonly ttlMs: number;
  // How long a request waits for a stale (being recompiled) or not-yet-compiled document.
  readonly waitMs: number;
  readonly pollMs?: number;
}

interface Entry {
  readonly value: ApiKeySnapshot | ScopeSnapshot | undefined;
  readonly productTenantId: string | undefined;
  readonly expiresAt: number;
}

type Kind = 'api_key' | 'scope';

// PolicySnapshotReader over the policy_snapshots table (ADR 0023): an in-process cache with a
// short expiry, evicted per product on LISTEN/NOTIFY (config changes and recompiles) and fully
// on a lost listener connection. Fails closed: a stale document is waited for, then refused; a
// document with an unknown snapshotVersion or an invalid shape is refused.
export class PostgresSnapshotReader implements PolicySnapshotReader {
  private readonly cache = new Map<string, Entry>();
  private readonly loading = new Map<string, Promise<Entry['value']>>();
  private readonly unlisten: (() => void)[] = [];
  // Bumped on every eviction, so a load that started before it is not cached afterwards.
  private generation = 0;

  constructor(
    private readonly connection: DatabaseConnection,
    private readonly options: SnapshotReaderOptions,
  ) {}

  async start(): Promise<void> {
    this.unlisten.push(
      await this.connection.listen(SNAPSHOTS_CHANNEL, (payload) => {
        if (payload === null) return this.clear();
        const parsed = safeJson(payload);
        const notification = snapshotNotificationSchema.safeParse(parsed);
        if (notification.success) this.evictProduct(notification.data.productTenantId);
        else this.clear();
      }),
      // Sent by the source-table triggers: the documents are stale from now on.
      await this.connection.listen(CONFIG_CHANGED_CHANNEL, (payload) =>
        payload === null || payload === '' ? this.clear() : this.evictProduct(payload),
      ),
    );
  }

  stop(): void {
    for (const fn of this.unlisten.splice(0)) fn();
  }

  apiKey(keyId: string): Promise<ApiKeySnapshot | undefined> {
    return this.get('api_key', keyId) as Promise<ApiKeySnapshot | undefined>;
  }

  scope(productTenantId: string, customerTenantId: string | null): Promise<ScopeSnapshot | undefined> {
    return this.get('scope', scopeSnapshotKey(productTenantId, customerTenantId), productTenantId) as Promise<
      ScopeSnapshot | undefined
    >;
  }

  clear(): void {
    this.generation++;
    this.cache.clear();
  }

  private evictProduct(productTenantId: string): void {
    this.generation++;
    for (const [key, entry] of this.cache) {
      // Misses are dropped too: the change may have created the missing key or customer.
      if (entry.productTenantId === undefined || entry.productTenantId === productTenantId) this.cache.delete(key);
    }
  }

  private async get(kind: Kind, key: string, productHint?: string): Promise<Entry['value']> {
    const cacheKey = `${kind}:${key}`;
    const cached = this.cache.get(cacheKey);
    const hit = cached !== undefined && cached.expiresAt > Date.now();
    platformMetrics.snapshot(kind, hit);
    if (hit) return cached.value;
    let pending = this.loading.get(cacheKey);
    if (pending === undefined) {
      const generation = this.generation;
      pending = this.load(kind, key, productHint)
        .then((value) => {
          if (generation === this.generation && this.options.ttlMs > 0) {
            this.cache.set(cacheKey, {
              value,
              productTenantId: value?.productTenantId,
              expiresAt: Date.now() + this.options.ttlMs,
            });
          }
          return value;
        })
        .finally(() => this.loading.delete(cacheKey));
      this.loading.set(cacheKey, pending);
    }
    return pending;
  }

  private async load(kind: Kind, key: string, productHint: string | undefined): Promise<Entry['value']> {
    const deadline = Date.now() + this.options.waitMs;
    for (;;) {
      let row;
      try {
        [row] = await this.connection.db
          .select({
            document: policySnapshots.document,
            stale: policySnapshots.stale,
            version: policySnapshots.snapshotVersion,
          })
          .from(policySnapshots)
          .where(and(eq(policySnapshots.kind, kind), eq(policySnapshots.snapshotKey, key)));
      } catch {
        throw new SnapshotUnavailableError('Policy snapshots cannot be read');
      }
      const pending = row === undefined ? await this.compilePending(productHint) : row.stale;
      if (!pending) return row === undefined ? undefined : this.parse(kind, row.version, row.document);
      if (Date.now() >= deadline) throw new SnapshotUnavailableError('Policy snapshot is being updated');
      await sleep(this.options.pollMs ?? 25);
    }
  }

  // A missing document may be one the compiler has not written yet (a key or customer created a
  // moment ago): wait while its product (or, for a key, any product) is marked for recompiling.
  private async compilePending(productTenantId: string | undefined): Promise<boolean> {
    if (this.options.waitMs === 0) return false;
    try {
      const [row] = await this.connection.db
        .select({ n: sql<number>`1` })
        .from(policySnapshotDirty)
        .where(productTenantId === undefined ? undefined : eq(policySnapshotDirty.productTenantId, productTenantId))
        .limit(1);
      return row !== undefined;
    } catch {
      throw new SnapshotUnavailableError('Policy snapshots cannot be read');
    }
  }

  private parse(kind: Kind, version: number, document: unknown): ApiKeySnapshot | ScopeSnapshot {
    // Legacy records predate organization governance. Only default revision 1 can pass live admission.
    if (
      version === 1 &&
      typeof document === 'object' &&
      document !== null &&
      'snapshotVersion' in document &&
      document.snapshotVersion === 1 &&
      !('organization' in document)
    ) {
      document = { ...document, snapshotVersion: SNAPSHOT_VERSION, organization: { id: 'default', revision: 1 } };
    } else if (version !== SNAPSHOT_VERSION) throw new SnapshotUnavailableError('Unsupported policy snapshot version');
    const parsed =
      kind === 'api_key' ? apiKeySnapshotSchema.safeParse(document) : scopeSnapshotSchema.safeParse(document);
    if (!parsed.success) throw new SnapshotUnavailableError('Invalid policy snapshot');
    return parsed.data;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
