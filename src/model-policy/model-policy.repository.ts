import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { DEFAULT_REDACTION_POLICY, type RedactionPolicy, redactionPolicySchema } from '../ai/contracts/index.js';
import { DATABASE, type Database, ownerScopeWhere } from '../database/index.js';
import { type CredentialProvider } from '../gateway/index.js';
import { type TenantScope } from '../tenancy/index.js';
import { modelPolicies } from './model-policy.schema.js';

export type CredentialFallback = 'none' | 'product';

export interface ModelPolicy {
  readonly allowedModels: readonly string[] | null;
  readonly defaultModels: Readonly<Record<string, string>>;
  readonly fallbackModels: Readonly<Record<string, readonly string[]>>;
  readonly credentialFallback: CredentialFallback | null;
  // Providers the fallback covers; null = no restriction at this level.
  readonly fallbackProviders: readonly CredentialProvider[] | null;
  // Product policy only (ADR 0027): accept requests marked as personal data.
  readonly personalDataMode: boolean;
  // Product policy only (ADR 0029): PII redaction before the gateway.
  readonly redaction: RedactionPolicy;
}

export interface StoredModelPolicy extends ModelPolicy {
  readonly updatedAt: Date;
}

// Tenant-scoped persistence for model policies. Exact-scope reads and writes only.
@Injectable()
export class ModelPolicyRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async get(scope: TenantScope): Promise<StoredModelPolicy | undefined> {
    const [row] = await this.db.select().from(modelPolicies).where(ownerScopeWhere(modelPolicies, scope));
    return row && toPolicy(row);
  }

  // Product- and customer-level policies of a product, for the policy snapshot compiler.
  async listForProduct(productTenantId: string): Promise<{ customerTenantId: string | null; policy: ModelPolicy }[]> {
    const rows = await this.db.select().from(modelPolicies).where(eq(modelPolicies.productTenantId, productTenantId));
    return rows
      .filter((row) => row.resourceType === null)
      .map((row) => ({ customerTenantId: row.customerTenantId, policy: toPolicy(row) }));
  }

  // Replaces the policy of exactly this scope (creates it if missing).
  async put(scope: TenantScope, policy: ModelPolicy): Promise<StoredModelPolicy> {
    const values = {
      allowedModels: policy.allowedModels === null ? null : [...policy.allowedModels],
      defaultModels: { ...policy.defaultModels },
      fallbackModels: Object.fromEntries(Object.entries(policy.fallbackModels).map(([k, v]) => [k, [...v]])),
      credentialFallback: policy.credentialFallback,
      fallbackProviders: policy.fallbackProviders === null ? null : [...policy.fallbackProviders],
      personalDataMode: policy.personalDataMode,
      redaction: isDefaultRedaction(policy.redaction) ? null : redactionPolicySchema.parse(policy.redaction),
    };
    // Update first; insert if missing. The unique owner index makes a concurrent insert lose
    // (DO NOTHING), in which case the second update applies.
    const update = () =>
      this.db
        .update(modelPolicies)
        .set({ ...values, updatedAt: sql`now()` })
        .where(ownerScopeWhere(modelPolicies, scope))
        .returning();
    const [updated] = await update();
    if (updated !== undefined) return toPolicy(updated);
    const [inserted] = await this.db
      .insert(modelPolicies)
      .values({
        productTenantId: scope.productTenantId,
        customerTenantId: scope.customerTenantId,
        resourceType: scope.resourceScope?.type ?? null,
        resourceId: scope.resourceScope?.id ?? null,
        ...values,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted !== undefined) return toPolicy(inserted);
    const [raced] = await update();
    return toPolicy(raced!);
  }
}

function toPolicy(row: typeof modelPolicies.$inferSelect): StoredModelPolicy {
  return {
    allowedModels: row.allowedModels,
    defaultModels: row.defaultModels,
    fallbackModels: row.fallbackModels,
    credentialFallback: row.credentialFallback as CredentialFallback | null,
    fallbackProviders: row.fallbackProviders as CredentialProvider[] | null,
    personalDataMode: row.personalDataMode,
    redaction: row.redaction === null ? DEFAULT_REDACTION_POLICY : redactionPolicySchema.parse(row.redaction),
    updatedAt: row.updatedAt,
  };
}

function isDefaultRedaction(policy: RedactionPolicy): boolean {
  return JSON.stringify(redactionPolicySchema.parse(policy)) === JSON.stringify(DEFAULT_REDACTION_POLICY);
}
