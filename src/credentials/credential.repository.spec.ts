import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../test/support/database.js';
import {
  INSTALLATION_SCOPE,
  type AccessContext,
  TenancyRepository,
  tenantScopeFromContext,
  trustedProductScope,
} from '../tenancy/index.js';
import { CredentialRepository } from './credential.repository.js';

const scopeOf = (over: Partial<AccessContext>) =>
  tenantScopeFromContext({ productTenantId: 'p1', customerTenantId: null, resourceScope: null, scopes: [], ...over });

describe('CredentialRepository (PostgreSQL)', () => {
  let database: TestDatabase;
  let repo: CredentialRepository;
  const product = scopeOf({});
  const custA = scopeOf({ customerTenantId: 'cust-a' });
  const custB = scopeOf({ customerTenantId: 'cust-b' });
  const otherProductA = scopeOf({ productTenantId: 'p2', customerTenantId: 'cust-a' });
  const input = { provider: 'openai' as const, mode: 'customer_byok' as const, defaultModel: null };

  beforeEach(async () => {
    database = await createTestDatabase();
    const tenancy = new TenancyRepository(database.db);
    for (const p of ['p1', 'p2']) await tenancy.createProductTenant(INSTALLATION_SCOPE, p);
    await tenancy.createCustomerTenant(trustedProductScope('p1'), { id: 'cust-a', parentCustomerTenantId: null });
    await tenancy.createCustomerTenant(trustedProductScope('p1'), { id: 'cust-b', parentCustomerTenantId: null });
    await tenancy.createCustomerTenant(trustedProductScope('p2'), { id: 'cust-a', parentCustomerTenantId: null });
    repo = new CredentialRepository(database.db);
  });

  afterEach(async () => {
    await database.close();
  });

  it('allows one credential per owner and provider, including at product level', async () => {
    expect(await repo.insertProvisioning(product, input)).toMatchObject({ status: 'provisioning', provider: 'openai' });
    expect(await repo.insertProvisioning(product, input)).toBeUndefined();
    expect(await repo.insertProvisioning(custA, input)).toBeDefined();
    expect(await repo.insertProvisioning(custA, input)).toBeUndefined();
    expect(await repo.insertProvisioning(custA, { ...input, provider: 'anthropic' })).toBeDefined();
    expect(await repo.insertProvisioning(otherProductA, input)).toBeDefined();
  });

  it('never returns, changes or deletes another tenant’s credential', async () => {
    const mine = (await repo.insertProvisioning(custA, input))!;
    for (const other of [product, custB, otherProductA]) {
      expect(await repo.get(other, mine.id)).toBeUndefined();
      expect(await repo.list(other)).toEqual([]);
      expect(await repo.findByProvider(other, 'openai')).toBeUndefined();
      expect(await repo.transition(other, mine.id, ['provisioning'], { status: 'failed' })).toBeUndefined();
    }
    await repo.transition(custA, mine.id, ['provisioning'], { status: 'deleting' });
    for (const other of [product, custB, otherProductA])
      expect(await repo.deleteDeprovisioned(other, mine.id)).toBe(false);
    expect(await repo.get(custA, mine.id)).toMatchObject({ status: 'deleting' });
  });

  it('applies transitions only from the expected status', async () => {
    const c = (await repo.insertProvisioning(custA, input))!;
    expect(await repo.transition(custA, c.id, ['active'], { status: 'disabled' })).toBeUndefined();
    const active = await repo.transition(custA, c.id, ['provisioning'], {
      status: 'active',
      gatewayReference: 'ref-1',
      keyHint: '0000',
    });
    expect(active).toMatchObject({ status: 'active', gatewayReference: 'ref-1', keyHint: '0000' });
    expect(active!.updatedAt.getTime()).toBeGreaterThanOrEqual(c.updatedAt.getTime());
    expect(await repo.deleteDeprovisioned(custA, c.id)).toBe(false);
  });

  it('enforces safe-metadata constraints in the database', async () => {
    const c = (await repo.insertProvisioning(custA, input))!;
    await expect(repo.transition(custA, c.id, ['provisioning'], { status: 'active' })).rejects.toThrow();
    await expect(
      repo.transition(custA, c.id, ['provisioning'], {
        status: 'active',
        gatewayReference: 'r',
        keyHint: 'sk-full-key',
      }),
    ).rejects.toThrow();
    await expect(
      repo.insertProvisioning(
        scopeOf({ customerTenantId: 'cust-a', resourceScope: { type: 'collection', id: 'c1' } }),
        {
          ...input,
          provider: 'google',
        },
      ),
    ).rejects.toThrow();
  });

  it('rejects malformed IDs without querying and lists stuck rows across tenants', async () => {
    expect(await repo.get(custA, 'not-a-uuid')).toBeUndefined();
    const a = (await repo.insertProvisioning(custA, input))!;
    const b = (await repo.insertProvisioning(otherProductA, input))!;
    const stuck = await repo.listStuck(['provisioning'], new Date(Date.now() + 60_000));
    expect(stuck.map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
    expect(await repo.listStuck(['provisioning'], new Date(Date.now() - 60_000))).toEqual([]);
  });
});
