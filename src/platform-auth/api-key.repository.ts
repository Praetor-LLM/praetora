import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { DATABASE, type Database } from '../database/index.js';
import {
  assertProductLevel,
  ID_PATTERN,
  isPlatformAction,
  type PlatformAction,
  RESOURCE_TYPE_PATTERN,
  type TenantScope,
} from '../tenancy/index.js';
import { generateApiKey } from '../common/api-key-format.js';
import { type StoredApiKey } from './api-key-store.js';
import { platformApiKeys } from './api-keys.schema.js';

export interface NewApiKey {
  readonly issuance?: { issuerId: string; purpose: 'personal' | 'service'; responsibleOwner: string };
  readonly name: string;
  readonly scopes: readonly PlatformAction[];
  readonly expiresAt: Date | null;
  readonly allowedCustomerTenantIds: readonly string[] | null;
  readonly allowedResourceTypes: readonly string[] | null;
}

// Safe view of a key for listings: never includes the secret hash.
export type ApiKeySummary = Omit<StoredApiKey, 'secretHash'> & {
  readonly name: string;
  readonly purpose: 'personal' | 'service' | 'legacy';
  readonly responsibleOwner: string | null;
  readonly issuerId: string | null;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
};

export class InvalidApiKeyInputError extends Error {
  constructor(field: string) {
    super(`Invalid API key input: ${field}`);
    this.name = 'InvalidApiKeyInputError';
  }
}

// Persistence for platform API keys. Management operations require a product-level scope and
// filter by its product. findByKeyId is the single unscoped lookup: authentication must find a
// key before any tenant is known, and its result is then the trusted source of the product.
@Injectable()
export class ApiKeyRepository {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // Returns the plaintext key exactly once. Only its hash is stored.
  async issue(scope: TenantScope, input: NewApiKey): Promise<{ plaintext: string; key: ApiKeySummary }> {
    assertProductLevel(scope, 'issueApiKey');
    validate(input);
    const generated = generateApiKey(this.config.platformEnvironment);
    const [row] = await this.db
      .insert(platformApiKeys)
      .values({
        ...input.issuance,
        keyId: generated.keyId,
        productTenantId: scope.productTenantId,
        name: input.name,
        secretHash: generated.secretHash,
        scopes: [...input.scopes],
        expiresAt: input.expiresAt,
        allowedCustomerTenantIds: input.allowedCustomerTenantIds && [...input.allowedCustomerTenantIds],
        allowedResourceTypes: input.allowedResourceTypes && [...input.allowedResourceTypes],
      })
      .returning();
    return { plaintext: generated.plaintext, key: toSummary(row!) };
  }

  async findByKeyId(keyId: string): Promise<StoredApiKey | undefined> {
    if (!/^[0-9a-f]{24}$/.test(keyId)) return undefined;
    const [row] = await this.db.select().from(platformApiKeys).where(eq(platformApiKeys.keyId, keyId));
    return row && { ...toSummary(row), secretHash: row.secretHash };
  }

  // Every key of a product with its secret hash, for the policy snapshot compiler (ADR 0023).
  // The product ID is platform-internal (a product marked for recompiling), never request input.
  async listForSnapshots(productTenantId: string): Promise<StoredApiKey[]> {
    const rows = await this.db
      .select()
      .from(platformApiKeys)
      .where(eq(platformApiKeys.productTenantId, productTenantId))
      .orderBy(asc(platformApiKeys.keyId));
    return rows.map((row) => ({ ...toSummary(row), secretHash: row.secretHash }));
  }

  async list(scope: TenantScope): Promise<ApiKeySummary[]> {
    assertProductLevel(scope, 'listApiKeys');
    const rows = await this.db
      .select()
      .from(platformApiKeys)
      .where(eq(platformApiKeys.productTenantId, scope.productTenantId))
      .orderBy(asc(platformApiKeys.createdAt));
    return rows.map(toSummary);
  }

  // Idempotent: revoking an already-revoked key of the same product returns true.
  async revoke(scope: TenantScope, keyId: string): Promise<boolean> {
    assertProductLevel(scope, 'revokeApiKey');
    const rows = await this.db
      .update(platformApiKeys)
      .set({ status: 'revoked', revokedAt: sql`coalesce(${platformApiKeys.revokedAt}, now())` })
      .where(and(eq(platformApiKeys.productTenantId, scope.productTenantId), eq(platformApiKeys.keyId, keyId)))
      .returning({ keyId: platformApiKeys.keyId });
    return rows.length > 0;
  }
}

function validate(input: NewApiKey): void {
  if (!/^[\w .:-]{1,100}$/.test(input.name)) throw new InvalidApiKeyInputError('name');
  if (input.scopes.length === 0 || !input.scopes.every((s) => isPlatformAction(s))) {
    throw new InvalidApiKeyInputError('scopes');
  }
  if (input.allowedCustomerTenantIds?.some((id) => !ID_PATTERN.test(id))) {
    throw new InvalidApiKeyInputError('allowedCustomerTenantIds');
  }
  if (input.allowedResourceTypes?.some((t) => !RESOURCE_TYPE_PATTERN.test(t))) {
    throw new InvalidApiKeyInputError('allowedResourceTypes');
  }
}

function toSummary(row: typeof platformApiKeys.$inferSelect): ApiKeySummary {
  return {
    keyId: row.keyId,
    productTenantId: row.productTenantId,
    name: row.name,
    scopes: row.scopes.filter(isPlatformAction),
    status: row.status === 'active' ? 'active' : 'revoked',
    expiresAt: row.expiresAt,
    allowedCustomerTenantIds: row.allowedCustomerTenantIds,
    allowedResourceTypes: row.allowedResourceTypes,
    createdAt: row.createdAt,
    purpose: row.purpose,
    responsibleOwner: row.responsibleOwner,
    issuerId: row.issuerId,
    revokedAt: row.revokedAt,
  };
}
