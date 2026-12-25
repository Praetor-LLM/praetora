import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, dumpAllRows, type TestDatabase } from '../../test/support/database.js';
import { loadConfig } from '../config/index.js';
import {
  INSTALLATION_SCOPE,
  TenancyRepository,
  tenantScopeFromContext,
  trustedProductScope,
} from '../tenancy/index.js';
import { parseApiKey } from '../common/api-key-format.js';
import { ApiKeyAuthenticator } from './api-key.authenticator.js';
import { ApiKeyRepository, InvalidApiKeyInputError, type NewApiKey } from './api-key.repository.js';
import { PostgresProductApiKeyStore } from './postgres-api-key-store.js';

const NEW_KEY: NewApiKey = {
  name: 'test key',
  scopes: ['ai:invoke'],
  expiresAt: null,
  allowedCustomerTenantIds: null,
  allowedResourceTypes: null,
};

describe('ApiKeyRepository (PostgreSQL)', () => {
  const config = loadConfig({ NODE_ENV: 'test', PLATFORM_ENVIRONMENT: 'dev' });
  const p1 = trustedProductScope('p1');
  const p2 = trustedProductScope('p2');
  let database: TestDatabase;
  let repo: ApiKeyRepository;

  beforeEach(async () => {
    database = await createTestDatabase();
    const tenancy = new TenancyRepository(database.db);
    await tenancy.createProductTenant(INSTALLATION_SCOPE, 'p1');
    await tenancy.createProductTenant(INSTALLATION_SCOPE, 'p2');
    repo = new ApiKeyRepository(database.db, config);
  });

  afterEach(async () => {
    await database.close();
  });

  it('issues a key that authenticates end to end through the Postgres store', async () => {
    const { plaintext, key } = await repo.issue(p1, NEW_KEY);
    expect(plaintext).toMatch(/^prt_dev_/);
    const authenticator = new ApiKeyAuthenticator(new PostgresProductApiKeyStore(repo), config);
    expect(await authenticator.authenticate(plaintext)).toMatchObject({ keyId: key.keyId, productTenantId: 'p1' });
  });

  it('never stores the plaintext key or secret, only its hash', async () => {
    const { plaintext, key } = await repo.issue(p1, NEW_KEY);
    const secret = parseApiKey(plaintext)!.secret;
    const dump = await dumpAllRows(database);
    expect(dump).not.toContain(plaintext);
    expect(dump).not.toContain(secret);
    expect(dump).toContain(key.keyId);
    expect(JSON.stringify(await repo.list(p1))).not.toContain('secret');
  });

  it('lists only the caller product keys', async () => {
    await repo.issue(p1, NEW_KEY);
    const { key: p2Key } = await repo.issue(p2, NEW_KEY);
    const listed = await repo.list(p1);
    expect(listed).toHaveLength(1);
    expect(listed.map((k) => k.keyId)).not.toContain(p2Key.keyId);
  });

  it('cannot revoke another product key', async () => {
    const { plaintext, key } = await repo.issue(p2, NEW_KEY);
    expect(await repo.revoke(p1, key.keyId)).toBe(false);
    expect((await repo.findByKeyId(key.keyId))?.status).toBe('active');
    expect(await repo.revoke(p2, key.keyId)).toBe(true);
    expect(await repo.revoke(p2, key.keyId)).toBe(true);
    const authenticator = new ApiKeyAuthenticator(new PostgresProductApiKeyStore(repo), config);
    expect(await authenticator.authenticate(plaintext.replace('prt_dev_', 'prt_dev_'))).toBeUndefined();
  });

  it('requires a product-level scope for management', async () => {
    const customerScope = tenantScopeFromContext({
      productTenantId: 'p1',
      customerTenantId: 'c',
      resourceScope: null,
      scopes: [],
    });
    await expect(repo.issue(customerScope, NEW_KEY)).rejects.toThrow(/product-level scope/);
    await expect(repo.list(customerScope)).rejects.toThrow(/product-level scope/);
    await expect(repo.revoke(customerScope, 'a'.repeat(24))).rejects.toThrow(/product-level scope/);
  });

  it.each<[string, Partial<NewApiKey>]>([
    ['name', { name: 'bad\nname' }],
    ['scopes', { scopes: [] }],
    ['scopes', { scopes: ['admin:*' as never] }],
    ['allowedCustomerTenantIds', { allowedCustomerTenantIds: ['has space'] }],
    ['allowedResourceTypes', { allowedResourceTypes: ['Bad'] }],
  ])('rejects invalid %s', async (_field, over) => {
    await expect(repo.issue(p1, { ...NEW_KEY, ...over })).rejects.toBeInstanceOf(InvalidApiKeyInputError);
  });

  it('cannot issue a key for an unknown product', async () => {
    await expect(repo.issue(trustedProductScope('ghost'), NEW_KEY)).rejects.toThrow();
  });

  it('returns nothing for malformed key IDs without querying', async () => {
    expect(await repo.findByKeyId("' or 1=1 --")).toBeUndefined();
  });
});
