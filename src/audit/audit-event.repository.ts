import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, lt } from 'drizzle-orm';
import { DATABASE, type Database, ownerScopeWhere } from '../database/index.js';
import { assertProductLevel, ID_PATTERN, type TenantScope } from '../tenancy/index.js';
import { auditEvents } from './audit.schema.js';

export type AuditOutcome = 'success' | 'failure' | 'denied';
export type AuditMetadata = Readonly<Record<string, string | number | boolean>>;

export interface NewAuditEvent {
  readonly action: string; // e.g. "api_key.issued"
  readonly targetType: string; // e.g. "api_key"
  readonly targetId: string | null;
  readonly outcome: AuditOutcome;
  readonly actorId: string | null;
  readonly apiKeyId: string | null;
  readonly correlationId: string;
  readonly metadata?: AuditMetadata;
}

export interface AuditEvent extends Required<NewAuditEvent> {
  readonly id: string;
  readonly occurredAt: Date;
}

export class UnsafeAuditMetadataError extends Error {
  constructor(reason: string) {
    super(`Audit metadata rejected: ${reason}`);
    this.name = 'UnsafeAuditMetadataError';
  }
}

const NAME_PATTERN = /^[a-z][a-z0-9_.]{0,63}$/;
// Audit records must never carry credentials or content. Keys that look like they could are
// rejected outright rather than silently redacted.
const FORBIDDEN_METADATA_KEY = /secret|password|passwd|token|api_?key|authorization|credential|prompt|content|body/i;
const MAX_METADATA_KEYS = 20;
const MAX_METADATA_VALUE_LENGTH = 256;

// Append-only audit trail. Reads and writes are filtered by the exact TenantScope; the only
// unscoped operation is retention purging by age.
@Injectable()
export class AuditEventRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async append(scope: TenantScope, event: NewAuditEvent): Promise<AuditEvent> {
    validateEvent(event);
    const [row] = await this.db
      .insert(auditEvents)
      .values({
        productTenantId: scope.productTenantId,
        customerTenantId: scope.customerTenantId,
        resourceType: scope.resourceScope?.type ?? null,
        resourceId: scope.resourceScope?.id ?? null,
        action: event.action,
        targetType: event.targetType,
        targetId: event.targetId,
        outcome: event.outcome,
        actorId: event.actorId,
        apiKeyId: event.apiKeyId,
        correlationId: event.correlationId,
        metadata: { ...(event.metadata ?? {}) },
      })
      .returning();
    return toEvent(row!);
  }

  async get(scope: TenantScope, id: string): Promise<AuditEvent | undefined> {
    if (!UUID.test(id)) return undefined;
    const [row] = await this.db
      .select()
      .from(auditEvents)
      .where(and(ownerScopeWhere(auditEvents, scope), eq(auditEvents.id, id)));
    return row && toEvent(row);
  }

  async list(scope: TenantScope, options: { limit?: number; before?: Date } = {}): Promise<AuditEvent[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const rows = await this.db
      .select()
      .from(auditEvents)
      .where(
        options.before === undefined
          ? ownerScopeWhere(auditEvents, scope)
          : and(ownerScopeWhere(auditEvents, scope), lt(auditEvents.occurredAt, options.before)),
      )
      .orderBy(desc(auditEvents.occurredAt))
      .limit(limit);
    return rows.map(toEvent);
  }

  // Platform administration only (ADR 0020): a product's events at every level (product,
  // customers, resources). Never exposed to tenants.
  async listProduct(scope: TenantScope, options: { limit?: number; before?: Date } = {}): Promise<AuditEvent[]> {
    assertProductLevel(scope, 'listProduct');
    const { productTenantId } = scope;
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const rows = await this.db
      .select()
      .from(auditEvents)
      .where(
        options.before === undefined
          ? eq(auditEvents.productTenantId, productTenantId)
          : and(eq(auditEvents.productTenantId, productTenantId), lt(auditEvents.occurredAt, options.before)),
      )
      .orderBy(desc(auditEvents.occurredAt))
      .limit(limit);
    return rows.map(toEvent);
  }

  // Retention (docs/persistence.md): removes events older than the cutoff across all tenants.
  // Platform maintenance only; never exposed to tenants.
  async purgeOlderThan(cutoff: Date): Promise<number> {
    const rows = await this.db
      .delete(auditEvents)
      .where(lt(auditEvents.occurredAt, cutoff))
      .returning({ id: auditEvents.id });
    return rows.length;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateEvent(event: NewAuditEvent): void {
  if (!NAME_PATTERN.test(event.action)) throw new UnsafeAuditMetadataError('action');
  if (!NAME_PATTERN.test(event.targetType)) throw new UnsafeAuditMetadataError('targetType');
  for (const [field, value] of [
    ['targetId', event.targetId],
    ['actorId', event.actorId],
  ] as const) {
    if (value !== null && !ID_PATTERN.test(value)) throw new UnsafeAuditMetadataError(field);
  }
  const entries = Object.entries(event.metadata ?? {});
  if (entries.length > MAX_METADATA_KEYS) throw new UnsafeAuditMetadataError('too many metadata keys');
  for (const [key, value] of entries) {
    if (!NAME_PATTERN.test(key) || FORBIDDEN_METADATA_KEY.test(key)) {
      throw new UnsafeAuditMetadataError(`metadata key "${key}" is not allowed`);
    }
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      throw new UnsafeAuditMetadataError(`metadata "${key}" must be a primitive`);
    }
    if (typeof value === 'string' && value.length > MAX_METADATA_VALUE_LENGTH) {
      throw new UnsafeAuditMetadataError(`metadata "${key}" is too long`);
    }
  }
}

function toEvent(row: typeof auditEvents.$inferSelect): AuditEvent {
  return {
    id: row.id,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    outcome: row.outcome as AuditOutcome,
    actorId: row.actorId,
    apiKeyId: row.apiKeyId,
    correlationId: row.correlationId,
    metadata: row.metadata,
    occurredAt: row.occurredAt,
  };
}
