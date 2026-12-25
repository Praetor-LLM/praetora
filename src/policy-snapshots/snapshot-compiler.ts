import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq, ne, or, sql } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { CredentialRepository, type StoredCredential } from '../credentials/index.js';
import {
  type ApiKeySnapshot,
  apiKeySnapshotSchema,
  policySnapshotDirty,
  policySnapshots,
  promptSnapshotKey,
  type ScopeSnapshot,
  scopeSnapshotKey,
  scopeSnapshotSchema,
  type SnapshotCredential,
  type SnapshotPayer,
  type SnapshotPrompt,
  type SnapshotQuota,
  SNAPSHOT_VERSION,
  SNAPSHOTS_CHANNEL,
} from '../data-plane/index.js';
import { type Database, DATABASE_CONNECTION, type DatabaseConnection } from '../database/index.js';
import { CREDENTIAL_PROVIDERS } from '../gateway/index.js';
import {
  effectivePolicy,
  EMPTY_MODEL_POLICY,
  ModelCatalog,
  type ModelPolicy,
  ModelPolicyRepository,
} from '../model-policy/index.js';
import { ApiKeyRepository } from '../platform-auth/index.js';
import { PromptRepository, type StoredPromptVersion } from '../prompts/index.js';
import { INSTALLATION_SCOPE, type CustomerTenant, TenancyRepository, trustedProductScope } from '../tenancy/index.js';
import {
  type BillingPolicy,
  BillingPolicyRepository,
  DEFAULT_PAYERS,
  listProductQuotas,
  type QuotaRow,
} from '../usage/index.js';

const MAX_CONFLICT_RETRIES = 5;

// Compiles a product's control-plane configuration into policy snapshots (ADR 0023,
// docs/contracts/policy-snapshots.md): one document per API key and one per product/customer
// scope, with every rule already resolved (key allowances, customer narrowing of the model
// policy, credential fallback, quotas, payers, prompt templates).
//
// A product is recompiled as a whole, in one REPEATABLE READ transaction that also clears its
// dirty mark. A configuration change committed concurrently either conflicts with that write
// (serialization failure: retried) or is newer than the transaction's snapshot and leaves the
// product marked dirty, so the compiler never clears a mark it has not seen through.
@Injectable()
export class SnapshotCompiler {
  private readonly logger = new Logger(SnapshotCompiler.name);
  private draining: Promise<number> | undefined;
  private again = false;

  constructor(
    @Inject(DATABASE_CONNECTION) private readonly connection: DatabaseConnection,
    private readonly catalog: ModelCatalog,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // Recompiles every product marked dirty. Concurrent calls share one run; a call made while a
  // run is in progress triggers one more run afterwards. Returns the number of products compiled.
  drain(): Promise<number> {
    if (this.draining !== undefined) {
      this.again = true;
      return this.draining;
    }
    this.draining = (async () => {
      let total = 0;
      do {
        this.again = false;
        total += await this.drainOnce();
      } while (this.again);
      return total;
    })().finally(() => (this.draining = undefined));
    return this.draining;
  }

  // Marks products whose snapshots were written by another snapshot format or model catalog, or
  // that have none yet (run at startup, before the first drain).
  async markOutdated(): Promise<void> {
    const db = this.connection.db;
    const outdated = db
      .selectDistinct({ productTenantId: policySnapshots.productTenantId })
      .from(policySnapshots)
      .where(
        or(
          ne(policySnapshots.snapshotVersion, SNAPSHOT_VERSION),
          ne(policySnapshots.catalogVersion, this.catalog.version),
        ),
      );
    const compiled = new Set(
      (
        await db
          .select({ key: policySnapshots.snapshotKey })
          .from(policySnapshots)
          .where(eq(policySnapshots.kind, 'scope'))
      ).map((r) => r.key),
    );
    const missing = (await new TenancyRepository(db).listProductTenants(INSTALLATION_SCOPE))
      .filter((p) => !compiled.has(p.id))
      .map((p) => ({ productTenantId: p.id }));
    for (const rows of [await outdated, missing]) {
      if (rows.length === 0) continue;
      await db
        .insert(policySnapshotDirty)
        .values(rows.map((r) => ({ productTenantId: r.productTenantId, markedAt: sql`clock_timestamp()` })))
        .onConflictDoNothing();
    }
  }

  async compileProduct(productTenantId: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.connection.db.transaction(
          async (tx) => {
            const documents = await this.documents(tx, productTenantId);
            await tx.delete(policySnapshots).where(eq(policySnapshots.productTenantId, productTenantId));
            if (documents.length > 0) {
              await tx.insert(policySnapshots).values(
                documents.map((document) => ({
                  kind: document.kind,
                  snapshotKey:
                    document.kind === 'api_key'
                      ? document.keyId
                      : scopeSnapshotKey(document.productTenantId, document.customerTenantId),
                  productTenantId,
                  snapshotVersion: SNAPSHOT_VERSION,
                  catalogVersion: this.catalog.version,
                  document,
                  stale: false,
                })),
              );
            }
            await tx.delete(policySnapshotDirty).where(eq(policySnapshotDirty.productTenantId, productTenantId));
          },
          { isolationLevel: 'repeatable read' },
        );
        break;
      } catch (err: unknown) {
        if (!isConcurrentCompile(err) || attempt >= MAX_CONFLICT_RETRIES) throw err;
      }
    }
    await this.connection
      .notify(SNAPSHOTS_CHANNEL, JSON.stringify({ v: 1, productTenantId }))
      .catch((err: unknown) => this.logger.warn({ err, productTenantId }, 'Snapshot notification failed'));
  }

  private async drainOnce(): Promise<number> {
    const dirty = await this.connection.db
      .select({ productTenantId: policySnapshotDirty.productTenantId })
      .from(policySnapshotDirty)
      .orderBy(policySnapshotDirty.markedAt);
    let compiled = 0;
    for (const { productTenantId } of dirty) {
      try {
        await this.compileProduct(productTenantId);
        compiled++;
      } catch (err: unknown) {
        // The product stays dirty (its snapshots stale, so the data plane fails closed for it)
        // and is retried by the next drain.
        this.logger.error({ err, productTenantId }, 'Policy snapshot compilation failed');
      }
    }
    return compiled;
  }

  // Every document of one product, read through the owning modules' repositories bound to the
  // compile transaction.
  private async documents(tx: Database, productTenantId: string): Promise<(ApiKeySnapshot | ScopeSnapshot)[]> {
    const tenancy = new TenancyRepository(tx);
    const product = await tenancy.runtimeProduct(productTenantId);
    if (product === undefined) return [];
    const productScope = trustedProductScope(productTenantId);
    const [customers, keys, policies, credentials, billing, quotas, prompts] = await Promise.all([
      tenancy.listCustomerTenants(productScope),
      new ApiKeyRepository(tx, this.config).listForSnapshots(productTenantId),
      new ModelPolicyRepository(tx).listForProduct(productTenantId),
      new CredentialRepository(tx).listForProduct(productTenantId),
      new BillingPolicyRepository(tx).listForProduct(productTenantId),
      listProductQuotas(tx, productTenantId),
      new PromptRepository(tx).listForProduct(productTenantId),
    ]);
    const productActive = product.status === 'active';
    const inputs: ProductInputs = {
      organization: product.organization,
      allowedModels: product.allowedModels,
      platformFunding: product.platformFunding,
      productTenantId,
      policies,
      credentials,
      billing,
      quotas,
      prompts,
    };

    const documents: (ApiKeySnapshot | ScopeSnapshot)[] = keys.map((key) =>
      apiKeySnapshotSchema.parse({
        snapshotVersion: SNAPSHOT_VERSION,
        kind: 'api_key',
        organization: product.organization,
        keyId: key.keyId,
        secretHash: key.secretHash,
        productTenantId,
        productActive,
        status: key.status,
        expiresAt: key.expiresAt?.toISOString() ?? null,
        scopes: [...key.scopes],
        allowedCustomerTenantIds: key.allowedCustomerTenantIds && [...key.allowedCustomerTenantIds],
        allowedResourceTypes: key.allowedResourceTypes && [...key.allowedResourceTypes],
      }),
    );
    documents.push(this.scopeDocument(inputs, productActive, null));
    for (const customer of customers) documents.push(this.scopeDocument(inputs, productActive, customer));
    return documents;
  }

  private scopeDocument(inputs: ProductInputs, productActive: boolean, customer: CustomerTenant | null): ScopeSnapshot {
    const customerId = customer?.id ?? null;
    const policyOf = (id: string | null): ModelPolicy =>
      inputs.policies.find((p) => p.customerTenantId === id)?.policy ?? EMPTY_MODEL_POLICY;
    const effective = effectivePolicy(
      this.catalog,
      policyOf(null),
      customerId === null ? EMPTY_MODEL_POLICY : policyOf(customerId),
      inputs.allowedModels,
    );

    const credentials: Record<string, SnapshotCredential> = {};
    for (const provider of CREDENTIAL_PROVIDERS) {
      const own = usableCredential(inputs.credentials, customerId, provider);
      const chosen =
        own ??
        (customerId !== null && effective.fallbackProviders.includes(provider)
          ? usableCredential(inputs.credentials, null, provider)
          : undefined);
      if (chosen !== undefined) credentials[provider] = chosen;
    }

    const billingOf = (id: string | null): BillingPolicy | undefined =>
      inputs.billing.find((b) => b.customerTenantId === id)?.policy;

    const payer = (field: keyof BillingPolicy, mode: keyof typeof DEFAULT_PAYERS): SnapshotPayer => {
      const selected =
        (customerId === null ? undefined : billingOf(customerId)?.[field]) ??
        billingOf(null)?.[field] ??
        (mode === 'platform_managed' && inputs.organization.id !== 'default' ? 'product_tenant' : DEFAULT_PAYERS[mode]);
      return selected === 'platform' && !inputs.platformFunding ? 'product_tenant' : selected;
    };

    const quotas: SnapshotQuota[] = inputs.quotas
      .filter((q) => q.customerTenantId === null || q.customerTenantId === customerId)
      .map((q) => ({
        level: q.customerTenantId === null ? 'product' : 'customer',
        window: q.window,
        maxRequests: q.maxRequests,
        maxTokens: q.maxTokens,
        maxConcurrent: q.maxConcurrent,
      }));

    // The scope's own versions shadow the product's; never another customer's.
    const prompts: Record<string, SnapshotPrompt> = {};
    for (const owner of customerId === null ? [null] : [null, customerId]) {
      for (const version of inputs.prompts.filter((p) => p.owner.customerTenantId === owner)) {
        prompts[promptSnapshotKey(version.name, version.version)] = promptDocument(version);
      }
    }

    return scopeSnapshotSchema.parse({
      snapshotVersion: SNAPSHOT_VERSION,
      kind: 'scope',
      organization: inputs.organization,
      productTenantId: inputs.productTenantId,
      customerTenantId: customerId,
      active: productActive && (customer === null || customer.status === 'active'),
      catalogVersion: this.catalog.version,
      catalog: this.catalog.list(),
      allowedModelIds: effective.allowedModels.map((m) => m.id),
      defaults: {
        ...(effective.defaults.chat !== undefined && { chat: effective.defaults.chat.modelId }),
        ...(effective.defaults.embeddings !== undefined && { embeddings: effective.defaults.embeddings.modelId }),
      },
      fallbacks: {
        ...(effective.fallbacks.chat !== undefined && { chat: effective.fallbacks.chat }),
        ...(effective.fallbacks.embeddings !== undefined && {
          embeddings: effective.fallbacks.embeddings,
        }),
      },
      credentials,
      quotas,
      payers: {
        customer_byok: payer('byokPayer', 'customer_byok'),
        platform_managed: payer('platformManagedPayer', 'platform_managed'),
      },
      prompts,
      personalDataMode: effective.personalDataMode,
      redaction: effective.redaction,
    });
  }
}

interface ProductInputs {
  readonly organization: ScopeSnapshot['organization'];
  readonly allowedModels: string[] | null;
  readonly platformFunding: boolean;
  readonly productTenantId: string;
  readonly policies: readonly { customerTenantId: string | null; policy: ModelPolicy }[];
  readonly credentials: readonly StoredCredential[];
  readonly billing: readonly { customerTenantId: string | null; policy: BillingPolicy }[];
  readonly quotas: readonly QuotaRow[];
  readonly prompts: readonly StoredPromptVersion[];
}

// The active, provisioned credential an owner (product: null, or a customer) has for a provider.
function usableCredential(
  credentials: readonly StoredCredential[],
  customerTenantId: string | null,
  provider: string,
): SnapshotCredential | undefined {
  const found = credentials.find(
    (c) =>
      c.owner.customerTenantId === customerTenantId &&
      c.owner.resourceScope === null &&
      c.provider === provider &&
      c.status === 'active' &&
      c.gatewayReference !== null,
  );
  if (found === undefined) return undefined;
  return {
    credentialId: found.id,
    mode: found.mode,
    owner: { productTenantId: found.owner.productTenantId, customerTenantId: found.owner.customerTenantId },
    gatewayReference: found.gatewayReference!,
    rotatedAt: found.rotatedAt?.toISOString() ?? null,
    zeroRetentionAttested: found.zeroRetentionAttestedAt !== null,
  };
}

function promptDocument(version: StoredPromptVersion): SnapshotPrompt {
  if (version.status !== 'active') return { status: 'inactive' };
  return {
    status: 'active',
    capability: version.capability,
    messages: version.messages.map((m) => ({ role: m.role, content: m.content })),
    variables: version.variables.map((v) => ({ name: v.name, required: v.required, maxLength: v.maxLength })),
    outputSchema: version.outputSchema === null ? null : { ...version.outputSchema },
  };
}

// A serialization failure, or another process (API, worker) writing the first snapshots of the same
// product at the same time: neither transaction sees rows to delete, so the second insert collides.
function isConcurrentCompile(err: unknown): boolean {
  for (let e: unknown = err; e !== undefined && e !== null; e = (e as { cause?: unknown }).cause) {
    const { code, constraint } = e as { code?: unknown; constraint?: unknown };
    if (code === '40001' || (code === '23505' && constraint === 'policy_snapshots_pk')) return true;
  }
  return false;
}
