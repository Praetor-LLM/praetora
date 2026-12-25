import { type INestApplication } from '@nestjs/common';
import { ApiKeyRepository, type NewApiKey } from '../../src/platform-auth/index.js';
import {
  INSTALLATION_SCOPE,
  PLATFORM_ACTIONS,
  TenancyRepository,
  trustedProductScope,
} from '../../src/tenancy/index.js';

// Two products with customers, a parent/child pair, a suspended customer and one product-level
// grant, plus API keys covering the authentication edge cases. Everything is written through the
// real repositories into the test database; secrets are generated per run.
export interface SeededKeys {
  readonly full: string; // p1, every scope, any customer/resource
  readonly limited: string; // p1, documents:read only, cust-a only, resource type "collection" only
  readonly customerLimited: string; // p1, every scope, cust-a only, any resource type
  readonly revoked: string;
  readonly expired: string;
  readonly otherProduct: string; // p2, every scope
  readonly suspendedProduct: string;
  readonly wrongEnvironment: string; // valid key ID and secret, but the environment segment is wrong
}

export interface SeededTenancy {
  readonly keys: SeededKeys;
  readonly keyIds: Record<keyof SeededKeys, string>;
}

export async function seedTenancy(app: INestApplication): Promise<SeededTenancy> {
  const tenancy = app.get(TenancyRepository);
  const apiKeys = app.get(ApiKeyRepository);
  const p1 = trustedProductScope('p1');
  const p2 = trustedProductScope('p2');

  for (const id of ['p1', 'p2', 'p-suspended']) await tenancy.createProductTenant(INSTALLATION_SCOPE, id);
  await tenancy.setProductTenantStatus(INSTALLATION_SCOPE, 'p-suspended', 'suspended');
  await tenancy.createCustomerTenant(p1, { id: 'cust-a', parentCustomerTenantId: null });
  await tenancy.createCustomerTenant(p1, { id: 'cust-a-child', parentCustomerTenantId: 'cust-a' });
  await tenancy.createCustomerTenant(p1, { id: 'cust-b', parentCustomerTenantId: null });
  await tenancy.createCustomerTenant(p1, { id: 'cust-suspended', parentCustomerTenantId: null });
  await tenancy.setCustomerTenantStatus(p1, 'cust-suspended', 'suspended');
  await tenancy.createCustomerTenant(p2, { id: 'cust-x', parentCustomerTenantId: null });
  await tenancy.createGrant(p1, {
    granteeCustomerTenantId: null,
    targetCustomerTenantId: '*',
    includeResourceScoped: true,
    actions: ['usage:read'],
  });

  const base: NewApiKey = {
    name: 'fixture',
    scopes: PLATFORM_ACTIONS,
    expiresAt: null,
    allowedCustomerTenantIds: null,
    allowedResourceTypes: null,
  };
  const issue = async (product: string, over: Partial<NewApiKey> = {}) =>
    apiKeys.issue(trustedProductScope(product), { ...base, ...over });

  const full = await issue('p1');
  const limited = await issue('p1', {
    scopes: ['documents:read'],
    allowedCustomerTenantIds: ['cust-a'],
    allowedResourceTypes: ['collection'],
  });
  const customerLimited = await issue('p1', { allowedCustomerTenantIds: ['cust-a'] });
  const revoked = await issue('p1');
  await apiKeys.revoke(p1, revoked.key.keyId);
  const expired = await issue('p1', { expiresAt: new Date(Date.now() - 60_000) });
  const otherProduct = await issue('p2');
  const suspendedProduct = await issue('p-suspended');
  const wrongEnvironment = await issue('p1');
  const wrongEnvPlaintext = wrongEnvironment.plaintext.replace(/^prt_[a-z0-9-]+_/, 'prt_otherenv_');

  const issued = { full, limited, customerLimited, revoked, expired, otherProduct, suspendedProduct, wrongEnvironment };
  return {
    keys: {
      full: full.plaintext,
      limited: limited.plaintext,
      customerLimited: customerLimited.plaintext,
      revoked: revoked.plaintext,
      expired: expired.plaintext,
      otherProduct: otherProduct.plaintext,
      suspendedProduct: suspendedProduct.plaintext,
      wrongEnvironment: wrongEnvPlaintext,
    },
    keyIds: Object.fromEntries(Object.entries(issued).map(([k, v]) => [k, v.key.keyId])) as Record<
      keyof SeededKeys,
      string
    >,
  };
}

// Headers that satisfy the `limited` key's allowances (cust-a, resource type "collection"), so a
// test reaches the route-scope check instead of being rejected earlier for missing claims.
export function limitedKeyHeaders(seeded: SeededTenancy): Record<string, string> {
  return {
    authorization: `Bearer ${seeded.keys.limited}`,
    'x-customer-tenant-id': 'cust-a',
    'x-resource-type': 'collection',
    'x-resource-id': 'c1',
  };
}
