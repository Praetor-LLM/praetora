import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { InMemoryTenancyDirectory } from '../tenancy/index.js';
import { InMemoryProductApiKeyStore, type StoredApiKey } from './api-key-store.js';
import { TenantContextRejectedError, TenantContextResolver } from './tenant-context.resolver.js';
import { toTrustedContextReference, TrustedContextRehydrator } from './trusted-context.js';

const KEY_ID = 'a'.repeat(24);
const OTHER_KEY_ID = 'b'.repeat(24);

const key = (over: Partial<StoredApiKey> = {}): StoredApiKey => ({
  keyId: KEY_ID,
  productTenantId: 'p1',
  secretHash: '0'.repeat(64),
  scopes: ['documents:read', 'documents:write', 'jobs:read'],
  status: 'active',
  expiresAt: null,
  allowedCustomerTenantIds: null,
  allowedResourceTypes: null,
  ...over,
});

describe('Trusted context propagation to workers', () => {
  let store: InMemoryProductApiKeyStore;
  let directory: InMemoryTenancyDirectory;
  let resolver: TenantContextResolver;
  let rehydrator: TrustedContextRehydrator;

  beforeEach(() => {
    store = new InMemoryProductApiKeyStore();
    store.replace([key(), key({ keyId: OTHER_KEY_ID, productTenantId: 'p2' })]);
    directory = new InMemoryTenancyDirectory();
    directory.replace({
      productTenants: [
        { id: 'p1', status: 'active' },
        { id: 'p2', status: 'active' },
      ],
      customerTenants: [
        { id: 'cust-a', productTenantId: 'p1', parentCustomerTenantId: null, status: 'active' },
        { id: 'cust-x', productTenantId: 'p2', parentCustomerTenantId: null, status: 'active' },
      ],
      grants: [],
    });
    resolver = new TenantContextResolver(directory, loadConfig({ NODE_ENV: 'test' }));
    rehydrator = new TrustedContextRehydrator(store, resolver);
  });

  const enqueue = async () =>
    toTrustedContextReference(
      await resolver.resolve(
        key(),
        { customerTenantId: 'cust-a', resourceScope: { type: 'collection', id: 'c1' }, actorId: 'user-1' },
        'corr-1',
      ),
    );

  const rejection = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (e: unknown) => (e instanceof TenantContextRejectedError ? e.reason : e),
    );

  it('round-trips a context through a JSON queue payload', async () => {
    const ref = await enqueue();
    const payload: unknown = JSON.parse(JSON.stringify({ job: 'ingest', context: ref }));
    const context = await rehydrator.rehydrate((payload as { context: unknown }).context);
    expect(context).toMatchObject({
      productTenantId: 'p1',
      customerTenantId: 'cust-a',
      resourceScope: { type: 'collection', id: 'c1' },
      actorId: 'user-1',
      correlationId: 'corr-1',
      principal: { kind: 'product_api_key', apiKeyId: KEY_ID },
    });
    expect(Object.isFrozen(context)).toBe(true);
  });

  it('rejects a payload whose product was tampered with', async () => {
    const ref = { ...(await enqueue()), productTenantId: 'p2' };
    await expect(rejection(rehydrator.rehydrate(ref))).resolves.toBe('product_mismatch');
  });

  it("rejects a payload pointing at another product's customer", async () => {
    const ref = { ...(await enqueue()), customerTenantId: 'cust-x' };
    await expect(rejection(rehydrator.rehydrate(ref))).resolves.toBe('customer_not_found');
  });

  it('rejects a payload that swaps in another product key', async () => {
    const ref = { ...(await enqueue()), apiKeyId: OTHER_KEY_ID };
    await expect(rejection(rehydrator.rehydrate(ref))).resolves.toBe('product_mismatch');
  });

  it('rejects when the key was revoked or deleted after enqueue', async () => {
    const ref = await enqueue();
    store.replace([key({ status: 'revoked' })]);
    await expect(rejection(rehydrator.rehydrate(ref))).resolves.toBe('credential_unusable');
    store.replace([]);
    await expect(rejection(rehydrator.rehydrate(ref))).resolves.toBe('credential_unusable');
  });

  it('rejects when the customer was suspended after enqueue', async () => {
    const ref = await enqueue();
    directory.replace({
      productTenants: [{ id: 'p1', status: 'active' }],
      customerTenants: [{ id: 'cust-a', productTenantId: 'p1', parentCustomerTenantId: null, status: 'suspended' }],
      grants: [],
    });
    await expect(rejection(rehydrator.rehydrate(ref))).resolves.toBe('customer_inactive');
  });

  it('never gains scopes from the payload and drops scopes revoked since enqueue', async () => {
    const ref = { ...(await enqueue()), scopes: ['documents:read', 'credentials:manage'] };
    store.replace([key({ scopes: ['documents:read', 'documents:write'] })]);
    const context = await rehydrator.rehydrate(ref);
    expect(context.scopes).toEqual(['documents:read']);
  });

  it('rejects malformed or unknown-version references', async () => {
    const ref = await enqueue();
    for (const bad of [null, 'ref', { ...ref, v: 2 }, { ...ref, extra: true }, { ...ref, scopes: ['admin:*'] }]) {
      await expect(rejection(rehydrator.rehydrate(bad))).resolves.toBe('malformed_reference');
    }
  });

  it('carries no secrets in the reference', async () => {
    const ref = await enqueue();
    expect(Object.keys(ref).sort()).toEqual(
      [
        'actorId',
        'apiKeyId',
        'correlationId',
        'customerTenantId',
        'productTenantId',
        'resourceScope',
        'scopes',
        'v',
      ].sort(),
    );
  });
});
