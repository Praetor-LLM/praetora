import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, lt, lte, sql } from 'drizzle-orm';
import { DATABASE, type Database, ownerScopeWhere } from '../database/index.js';
import { type CredentialProvider } from '../gateway/index.js';
import {
  type OwnerScope,
  type TenantScope,
  type AdministrativeReportScope,
  reportProductId,
} from '../tenancy/index.js';
import { aiCredentials } from './credentials.schema.js';

export const CREDENTIAL_STATUSES = ['provisioning', 'active', 'disabled', 'invalid', 'failed', 'deleting'] as const;
export type CredentialStatus = (typeof CREDENTIAL_STATUSES)[number];
export type CredentialMode = 'customer_byok' | 'platform_managed';

// Stored credential metadata. Contains no key material.
export interface StoredCredential {
  readonly id: string;
  readonly owner: OwnerScope;
  readonly mode: CredentialMode;
  readonly provider: CredentialProvider;
  readonly status: CredentialStatus;
  readonly gatewayReference: string | null;
  readonly keyHint: string | null;
  readonly defaultModel: string | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly rotatedAt: Date | null;
  readonly zeroRetentionAttestedAt: Date | null;
  readonly zeroRetentionAttestedBy: string | null;
}

export interface CredentialPatch {
  readonly status?: CredentialStatus;
  readonly gatewayReference?: string | null;
  readonly keyHint?: string | null;
  readonly defaultModel?: string | null;
  readonly lastErrorCode?: string | null;
  readonly rotatedAt?: Date | null;
  readonly zeroRetentionAttestedAt?: Date | null;
  readonly zeroRetentionAttestedBy?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Tenant-scoped persistence for credential metadata (docs/persistence.md). Every read and write
// is filtered by the exact TenantScope; state changes are conditional on the expected current
// status so concurrent lifecycle calls cannot both win.
@Injectable()
export class CredentialRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  // Inserts a credential in `provisioning`. Returns undefined if the owner already has one for
  // this provider (unique index), so callers can decide between conflict and retry.
  async insertProvisioning(
    scope: TenantScope,
    input: { provider: CredentialProvider; mode: CredentialMode; defaultModel: string | null },
  ): Promise<StoredCredential | undefined> {
    const [row] = await this.db
      .insert(aiCredentials)
      .values({
        productTenantId: scope.productTenantId,
        customerTenantId: scope.customerTenantId,
        resourceType: scope.resourceScope?.type ?? null,
        resourceId: scope.resourceScope?.id ?? null,
        mode: input.mode,
        provider: input.provider,
        status: 'provisioning',
        defaultModel: input.defaultModel,
      })
      .onConflictDoNothing()
      .returning();
    return row && toCredential(row);
  }

  async get(scope: TenantScope, id: string): Promise<StoredCredential | undefined> {
    if (!UUID.test(id)) return undefined;
    const [row] = await this.db
      .select()
      .from(aiCredentials)
      .where(and(ownerScopeWhere(aiCredentials, scope), eq(aiCredentials.id, id)));
    return row && toCredential(row);
  }

  async findByProvider(scope: TenantScope, provider: CredentialProvider): Promise<StoredCredential | undefined> {
    const [row] = await this.db
      .select()
      .from(aiCredentials)
      .where(and(ownerScopeWhere(aiCredentials, scope), eq(aiCredentials.provider, provider)));
    return row && toCredential(row);
  }

  // Every credential of a product (product- and customer-owned), for the policy snapshot compiler.
  async listForProduct(productTenantId: string): Promise<StoredCredential[]> {
    const rows = await this.db
      .select()
      .from(aiCredentials)
      .where(eq(aiCredentials.productTenantId, productTenantId))
      .orderBy(asc(aiCredentials.provider));
    return rows.map(toCredential);
  }

  async list(scope: TenantScope): Promise<StoredCredential[]> {
    const rows = await this.db
      .select()
      .from(aiCredentials)
      .where(ownerScopeWhere(aiCredentials, scope))
      .orderBy(asc(aiCredentials.provider));
    return rows.map(toCredential);
  }

  // Applies `patch` only if the credential is currently in one of `from`. Returns the updated
  // credential, or undefined when it does not exist in this scope or is in another state.
  async transition(
    scope: TenantScope,
    id: string,
    from: readonly CredentialStatus[],
    patch: CredentialPatch,
    // Only if the credential has not changed since (e.g. rotated after a rejection was observed).
    unchangedSince?: Date,
  ): Promise<StoredCredential | undefined> {
    if (!UUID.test(id)) return undefined;
    const [row] = await this.db
      .update(aiCredentials)
      .set({ ...patch, updatedAt: sql`now()` })
      .where(
        and(
          ownerScopeWhere(aiCredentials, scope),
          eq(aiCredentials.id, id),
          inArray(aiCredentials.status, from),
          unchangedSince === undefined ? undefined : lte(aiCredentials.updatedAt, unchangedSince),
        ),
      )
      .returning();
    return row && toCredential(row);
  }

  // Removes the row once the gateway side is gone. Only credentials in `deleting` can be removed.
  async deleteDeprovisioned(scope: TenantScope, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const rows = await this.db
      .delete(aiCredentials)
      .where(and(ownerScopeWhere(aiCredentials, scope), eq(aiCredentials.id, id), eq(aiCredentials.status, 'deleting')))
      .returning({ id: aiCredentials.id });
    return rows.length > 0;
  }

  // Platform administration only (ADR 0020): credential counts by status across all tenants, or
  // for one product. Counts only, never keys or references.
  async statusCounts(scope: AdministrativeReportScope): Promise<Record<string, number>> {
    const productTenantId = reportProductId(scope);
    const rows = await this.db
      .select({ status: aiCredentials.status, n: sql<number>`count(*)::int` })
      .from(aiCredentials)
      .where(productTenantId === null ? undefined : eq(aiCredentials.productTenantId, productTenantId))
      .groupBy(aiCredentials.status);
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  // Platform maintenance (reconciliation) only: rows stuck in a transitional status across all
  // tenants. Never exposed to tenants; callers re-scope each row with trustedStoredScope().
  async listStuck(
    statuses: readonly CredentialStatus[],
    updatedBefore: Date,
    limit = 100,
  ): Promise<StoredCredential[]> {
    const rows = await this.db
      .select()
      .from(aiCredentials)
      .where(and(inArray(aiCredentials.status, statuses), lt(aiCredentials.updatedAt, updatedBefore)))
      .orderBy(asc(aiCredentials.updatedAt))
      .limit(limit);
    return rows.map(toCredential);
  }
}

function toCredential(row: typeof aiCredentials.$inferSelect): StoredCredential {
  return {
    id: row.id,
    owner: {
      productTenantId: row.productTenantId,
      customerTenantId: row.customerTenantId,
      resourceScope:
        row.resourceType === null || row.resourceId === null ? null : { type: row.resourceType, id: row.resourceId },
    },
    mode: row.mode as CredentialMode,
    provider: row.provider as CredentialProvider,
    status: row.status as CredentialStatus,
    gatewayReference: row.gatewayReference,
    keyHint: row.keyHint,
    defaultModel: row.defaultModel,
    lastErrorCode: row.lastErrorCode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    rotatedAt: row.rotatedAt,
    zeroRetentionAttestedAt: row.zeroRetentionAttestedAt,
    zeroRetentionAttestedBy: row.zeroRetentionAttestedBy,
  };
}
