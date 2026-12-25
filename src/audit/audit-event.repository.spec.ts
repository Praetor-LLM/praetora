import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, dumpAllRows, type TestDatabase } from '../../test/support/database.js';
import {
  INSTALLATION_SCOPE,
  type AccessContext,
  TenancyRepository,
  tenantScopeFromContext,
  trustedProductScope,
} from '../tenancy/index.js';
import { AuditEventRepository, type NewAuditEvent, UnsafeAuditMetadataError } from './audit-event.repository.js';

const scopeOf = (over: Partial<AccessContext>) =>
  tenantScopeFromContext({ productTenantId: 'p1', customerTenantId: null, resourceScope: null, scopes: [], ...over });

const event = (over: Partial<NewAuditEvent> = {}): NewAuditEvent => ({
  action: 'credential.created',
  targetType: 'credential',
  targetId: 'cred-1',
  outcome: 'success',
  actorId: 'user-1',
  apiKeyId: 'a'.repeat(24),
  correlationId: 'corr-1',
  metadata: { provider: 'openai', last4: '0000' },
  ...over,
});

describe('AuditEventRepository (PostgreSQL)', () => {
  let database: TestDatabase;
  let repo: AuditEventRepository;

  const product = scopeOf({});
  const custA = scopeOf({ customerTenantId: 'cust-a' });
  const custB = scopeOf({ customerTenantId: 'cust-b' });
  const custAc1 = scopeOf({ customerTenantId: 'cust-a', resourceScope: { type: 'collection', id: 'c1' } });
  const custAc2 = scopeOf({ customerTenantId: 'cust-a', resourceScope: { type: 'collection', id: 'c2' } });
  const otherProduct = scopeOf({ productTenantId: 'p2', customerTenantId: 'cust-a' });

  beforeEach(async () => {
    database = await createTestDatabase();
    const tenancy = new TenancyRepository(database.db);
    await tenancy.createProductTenant(INSTALLATION_SCOPE, 'p1');
    await tenancy.createProductTenant(INSTALLATION_SCOPE, 'p2');
    repo = new AuditEventRepository(database.db);
  });

  afterEach(async () => {
    await database.close();
  });

  it('reads back events only in the exact scope they were written in', async () => {
    const written = {
      product: await repo.append(product, event({ targetId: 'product' })),
      custA: await repo.append(custA, event({ targetId: 'cust-a' })),
      custB: await repo.append(custB, event({ targetId: 'cust-b' })),
      custAc1: await repo.append(custAc1, event({ targetId: 'cust-a-c1' })),
      otherProduct: await repo.append(otherProduct, event({ targetId: 'other-product' })),
    };
    const ids = async (scope: typeof product) => (await repo.list(scope)).map((e) => e.targetId);

    expect(await ids(product)).toEqual(['product']);
    expect(await ids(custA)).toEqual(['cust-a']);
    expect(await ids(custB)).toEqual(['cust-b']);
    expect(await ids(custAc1)).toEqual(['cust-a-c1']);
    expect(await ids(custAc2)).toEqual([]);
    expect(await ids(otherProduct)).toEqual(['other-product']);

    // Cross-product, cross-customer, parent/child and cross-resource gets all miss.
    expect(await repo.get(custA, written.otherProduct.id)).toBeUndefined();
    expect(await repo.get(custA, written.custB.id)).toBeUndefined();
    expect(await repo.get(product, written.custA.id)).toBeUndefined();
    expect(await repo.get(custA, written.custAc1.id)).toBeUndefined();
    expect(await repo.get(custAc2, written.custAc1.id)).toBeUndefined();
    expect(await repo.get(custA, written.custA.id)).toMatchObject({ targetId: 'cust-a' });
  });

  it('purges only by age (retention)', async () => {
    await repo.append(custA, event());
    await database.client.query("update audit_events set occurred_at = now() - interval '400 days'");
    await repo.append(custB, event());
    expect(await repo.purgeOlderThan(new Date(Date.now() - 365 * 86_400_000))).toBe(1);
    expect(await repo.list(custA)).toEqual([]);
    expect(await repo.list(custB)).toHaveLength(1);
  });

  it.each([
    ['a secret-looking key', { apiKey: 'x' }],
    ['a token key', { access_token: 'x' }],
    ['a prompt key', { prompt: 'x' }],
    ['an object value', { nested: { a: 1 } as never }],
    ['an oversized value', { note: 'x'.repeat(257) }],
  ])('rejects metadata with %s', async (_label, metadata) => {
    await expect(repo.append(custA, event({ metadata }))).rejects.toBeInstanceOf(UnsafeAuditMetadataError);
  });

  it('rejects malformed action and identifier fields', async () => {
    await expect(repo.append(custA, event({ action: 'DROP TABLE' }))).rejects.toBeInstanceOf(UnsafeAuditMetadataError);
    await expect(repo.append(custA, event({ actorId: 'bad id' }))).rejects.toBeInstanceOf(UnsafeAuditMetadataError);
  });

  it('stores no credential material', async () => {
    await repo.append(custA, event());
    expect(await dumpAllRows(database)).not.toMatch(/sk-|prt_|secret/);
  });

  it('enforces resource-scope completeness and product existence in the database', async () => {
    await expect(
      database.client.query(
        "insert into audit_events (product_tenant_id, resource_type, action, target_type, outcome, correlation_id) values ('p1', 'collection', 'a', 'b', 'success', 'c')",
      ),
    ).rejects.toThrow();
    await expect(repo.append(trustedProductScope('ghost'), event())).rejects.toThrow();
  });
});
