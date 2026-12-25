import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import { CONSOLE_DELEGATION, type ConsoleDelegation } from '../common/auth/console-delegation.js';
import { ID_PATTERN, PLATFORM_ACTIONS, RESOURCE_TYPE_PATTERN } from '../tenancy/index.js';
import { consoleKey } from './console-key.js';
import { isUsable, PRODUCT_API_KEY_STORE, type ProductApiKeyStore } from './api-key-store.js';
import { type RequestContext } from './request-context.js';
import { TenantContextRejectedError, TenantContextResolver } from './tenant-context.resolver.js';

// What a job persists about the context that enqueued it: references only, no secrets.
// A reference is a claim, not a credential. TrustedContextRehydrator re-validates everything at
// execution time, so a tampered or stale queue payload cannot widen access.
const referenceFields = {
  productTenantId: z.string().regex(ID_PATTERN),
  customerTenantId: z.string().regex(ID_PATTERN).nullable(),
  resourceScope: z
    .strictObject({ type: z.string().regex(RESOURCE_TYPE_PATTERN), id: z.string().regex(ID_PATTERN) })
    .nullable(),
  actorId: z.string().regex(ID_PATTERN).nullable(),
  correlationId: z.string().min(1).max(128),
  scopes: z.array(z.enum(PLATFORM_ACTIONS)).max(PLATFORM_ACTIONS.length),
};

// v1: enqueued with a product API key. v2: enqueued by a console user in a product console
// (ADR 0021).
export const trustedContextReferenceSchema = z.discriminatedUnion('v', [
  z.strictObject({ v: z.literal(1), apiKeyId: z.string().regex(/^[0-9a-f]{24}$/), ...referenceFields }),
  z.strictObject({
    v: z.literal(2),
    userId: z.uuid(),
    username: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
    ...referenceFields,
  }),
]);

export type TrustedContextReference = z.infer<typeof trustedContextReferenceSchema>;

export function toTrustedContextReference(context: RequestContext): TrustedContextReference {
  const fields = {
    productTenantId: context.productTenantId,
    customerTenantId: context.customerTenantId,
    resourceScope: context.resourceScope === null ? null : { ...context.resourceScope },
    actorId: context.actorId,
    correlationId: context.correlationId,
    scopes: [...context.scopes],
  };
  const p = context.principal;
  return p.kind === 'product_api_key'
    ? { v: 1, apiKeyId: p.apiKeyId, ...fields }
    : { v: 2, userId: p.userId, username: p.username, ...fields };
}

// Rebuilds a RequestContext for a worker from a persisted reference. Checks, in order: reference
// shape; the key still exists and is usable; the key still belongs to the referenced product;
// customer/resource claims are still valid (same rules as HTTP). Scopes are the intersection of
// what the job was granted and what the key holds now, so revocations take effect immediately.
@Injectable()
export class TrustedContextRehydrator {
  constructor(
    @Inject(PRODUCT_API_KEY_STORE) private readonly store: ProductApiKeyStore,
    private readonly resolver: TenantContextResolver,
    @Optional() @Inject(CONSOLE_DELEGATION) private readonly delegation?: ConsoleDelegation,
  ) {}

  async rehydrate(raw: unknown, now: Date = new Date()): Promise<RequestContext> {
    const parsed = trustedContextReferenceSchema.safeParse(raw);
    if (!parsed.success) throw new TenantContextRejectedError('malformed_reference');
    const ref = parsed.data;
    const claims = { customerTenantId: ref.customerTenantId, resourceScope: ref.resourceScope, actorId: ref.actorId };

    if (ref.v === 2) {
      // The user must still be active and still hold access to the product.
      const access = await this.delegation?.currentAccess(ref.userId, ref.productTenantId, ref.customerTenantId);
      if (access === undefined || access.username !== ref.username) {
        throw new TenantContextRejectedError('credential_unusable');
      }
      const key = consoleKey(access);
      const scopes = ref.scopes.filter((scope) => key.scopes.includes(scope));
      return this.resolver.resolve(key, claims, ref.correlationId, scopes, {
        kind: 'console_user',
        apiKeyId: null,
        userId: access.userId,
        username: access.username,
      });
    }

    const key = await this.store.findByKeyId(ref.apiKeyId);
    if (key === undefined || !isUsable(key, now)) throw new TenantContextRejectedError('credential_unusable');
    if (key.productTenantId !== ref.productTenantId) throw new TenantContextRejectedError('product_mismatch');

    const scopes = ref.scopes.filter((scope) => key.scopes.includes(scope));
    return this.resolver.resolve(key, claims, ref.correlationId, scopes);
  }
}
