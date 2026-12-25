import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, max, sql } from 'drizzle-orm';
import { DATABASE, type Database, ownerScopeWhere } from '../database/index.js';
import { type OwnerScope, type TenantScope } from '../tenancy/index.js';
import { promptVersions, type StoredPromptMessage, type StoredPromptVariable } from './prompts.schema.js';

export type PromptStatus = 'draft' | 'active' | 'retired';

export interface StoredPromptVersion {
  readonly id: string;
  readonly owner: OwnerScope;
  readonly name: string;
  readonly version: number;
  readonly capability: string;
  readonly description: string | null;
  readonly messages: readonly StoredPromptMessage[];
  readonly variables: readonly StoredPromptVariable[];
  readonly outputSchema: Readonly<Record<string, unknown>> | null;
  readonly contentHash: string;
  readonly status: PromptStatus;
  readonly createdByApiKeyId: string | null;
  readonly createdByActorId: string | null;
  readonly createdAt: Date;
  readonly activatedAt: Date | null;
  readonly retiredAt: Date | null;
}

export interface NewPromptVersion {
  readonly name: string;
  readonly capability: string;
  readonly description: string | null;
  readonly messages: readonly StoredPromptMessage[];
  readonly variables: readonly StoredPromptVariable[];
  readonly outputSchema: Readonly<Record<string, unknown>> | null;
  readonly contentHash: string;
  readonly status: PromptStatus;
  readonly createdByApiKeyId: string | null;
  readonly createdByActorId: string | null;
}

// Tenant-scoped persistence for prompt versions. Exact-scope reads and writes only; content is
// append-only (new versions), status changes are conditional.
@Injectable()
export class PromptRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  // Appends the next version number for (scope, name). Retries if a concurrent create took it.
  async append(scope: TenantScope, input: NewPromptVersion): Promise<StoredPromptVersion> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const [current] = await this.db
        .select({ latest: max(promptVersions.version) })
        .from(promptVersions)
        .where(and(ownerScopeWhere(promptVersions, scope), eq(promptVersions.name, input.name)));
      const [row] = await this.db
        .insert(promptVersions)
        .values({
          productTenantId: scope.productTenantId,
          customerTenantId: scope.customerTenantId,
          resourceType: scope.resourceScope?.type ?? null,
          resourceId: scope.resourceScope?.id ?? null,
          ...input,
          messages: [...input.messages],
          variables: [...input.variables],
          outputSchema: input.outputSchema === null ? null : { ...input.outputSchema },
          version: (current?.latest ?? 0) + 1,
          activatedAt: input.status === 'active' ? new Date() : null,
        })
        .onConflictDoNothing()
        .returning();
      if (row !== undefined) return toVersion(row);
    }
    throw new Error('Could not allocate a prompt version number');
  }

  async get(scope: TenantScope, name: string, version: number): Promise<StoredPromptVersion | undefined> {
    const [row] = await this.db
      .select()
      .from(promptVersions)
      .where(
        and(ownerScopeWhere(promptVersions, scope), eq(promptVersions.name, name), eq(promptVersions.version, version)),
      );
    return row && toVersion(row);
  }

  async listVersions(scope: TenantScope, name: string): Promise<StoredPromptVersion[]> {
    const rows = await this.db
      .select()
      .from(promptVersions)
      .where(and(ownerScopeWhere(promptVersions, scope), eq(promptVersions.name, name)))
      .orderBy(desc(promptVersions.version));
    return rows.map(toVersion);
  }

  // Every version of every prompt of a product, for the policy snapshot compiler.
  async listForProduct(productTenantId: string): Promise<StoredPromptVersion[]> {
    const rows = await this.db
      .select()
      .from(promptVersions)
      .where(eq(promptVersions.productTenantId, productTenantId))
      .orderBy(asc(promptVersions.name), asc(promptVersions.version));
    return rows.map(toVersion);
  }

  async list(scope: TenantScope, limit = 200): Promise<StoredPromptVersion[]> {
    const rows = await this.db
      .select()
      .from(promptVersions)
      .where(ownerScopeWhere(promptVersions, scope))
      .orderBy(asc(promptVersions.name), desc(promptVersions.version))
      .limit(limit);
    return rows.map(toVersion);
  }

  async setStatus(
    scope: TenantScope,
    name: string,
    version: number,
    from: readonly PromptStatus[],
    to: PromptStatus,
  ): Promise<StoredPromptVersion | undefined> {
    const [row] = await this.db
      .update(promptVersions)
      .set({
        status: to,
        ...(to === 'active' && { activatedAt: sql`now()` }),
        ...(to === 'retired' && { retiredAt: sql`now()` }),
      })
      .where(
        and(
          ownerScopeWhere(promptVersions, scope),
          eq(promptVersions.name, name),
          eq(promptVersions.version, version),
          inArray(promptVersions.status, from),
        ),
      )
      .returning();
    return row && toVersion(row);
  }
}

function toVersion(row: typeof promptVersions.$inferSelect): StoredPromptVersion {
  return {
    id: row.id,
    owner: {
      productTenantId: row.productTenantId,
      customerTenantId: row.customerTenantId,
      resourceScope:
        row.resourceType === null || row.resourceId === null ? null : { type: row.resourceType, id: row.resourceId },
    },
    name: row.name,
    version: row.version,
    capability: row.capability,
    description: row.description,
    messages: row.messages,
    variables: row.variables,
    outputSchema: row.outputSchema,
    contentHash: row.contentHash,
    status: row.status as PromptStatus,
    createdByApiKeyId: row.createdByApiKeyId,
    createdByActorId: row.createdByActorId,
    createdAt: row.createdAt,
    activatedAt: row.activatedAt,
    retiredAt: row.retiredAt,
  };
}
