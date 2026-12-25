import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { usageAttempt, usageRecord } from '../../test/support/data-plane-fixtures.js';
import { createTestDatabase, type TestDatabase } from '../../test/support/database.js';
import { PostgresUsageLedger } from '../data-plane/index.js';
import {
  INSTALLATION_SCOPE,
  type AccessContext,
  TenancyRepository,
  tenantScopeFromContext,
  trustedProductScope,
} from '../tenancy/index.js';
import { UsageLedgerRepository } from './usage-ledger.repository.js';

const scopeOf = (over: Partial<AccessContext>) =>
  tenantScopeFromContext({ productTenantId: 'p1', customerTenantId: null, resourceScope: null, scopes: [], ...over });

// The data plane's batched writer appends; this repository only reads (ADR 0023).
describe('UsageLedgerRepository (PostgreSQL)', () => {
  let database: TestDatabase;
  let repo: UsageLedgerRepository;
  let writer: PostgresUsageLedger;
  const custA = scopeOf({ customerTenantId: 'cust-a' });
  const custB = scopeOf({ customerTenantId: 'cust-b' });
  const otherProduct = scopeOf({ productTenantId: 'p2', customerTenantId: 'cust-a' });
  const period = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) };

  beforeEach(async () => {
    database = await createTestDatabase();
    const tenancy = new TenancyRepository(database.db);
    for (const p of ['p1', 'p2']) await tenancy.createProductTenant(INSTALLATION_SCOPE, p);
    for (const c of ['cust-a', 'cust-b']) {
      await tenancy.createCustomerTenant(trustedProductScope('p1'), { id: c, parentCustomerTenantId: null });
    }
    repo = new UsageLedgerRepository(database.db);
    writer = new PostgresUsageLedger(database, { flushMs: 10_000, batchSize: 100, queueLimit: 100, counterCacheMs: 0 });
  });

  afterEach(async () => {
    await writer.stop();
    await database.close();
  });

  const append = async (...records: ReturnType<typeof usageRecord>[]) => {
    for (const r of records) writer.record(r);
    await writer.flush();
  };

  it('counts a logical request once while accounting for every attempt’s usage', async () => {
    await append(
      usageRecord({
        attempts: [
          usageAttempt(1, {
            outcome: 'rate_limited',
            usageSource: 'unavailable',
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
          }),
          usageAttempt(2, { outcome: 'provider_transient', inputTokens: 10, outputTokens: null, totalTokens: 10 }),
          usageAttempt(3),
        ],
      }),
    );
    const [row] = await repo.summary({ kind: 'exact', scope: custA }, period, []);
    expect(row).toEqual({
      group: {},
      requests: 1,
      succeeded: 1,
      failed: 0,
      attempts: 3,
      inputTokens: 20,
      outputTokens: 5,
      totalTokens: 25,
      attemptsWithoutUsage: 1,
    });
  });

  it('ingests idempotently: a replayed record does not duplicate the request or its attempts', async () => {
    const record = usageRecord();
    await append(record, record);
    await append(record);
    const [row] = await repo.summary({ kind: 'exact', scope: custA }, period, []);
    expect(row).toMatchObject({ requests: 1, attempts: 1, totalTokens: 15 });
    expect((await repo.get(custA, record.id))?.attempts).toHaveLength(1);
  });

  it('never exposes another tenant’s requests', async () => {
    const record = usageRecord();
    await append(record);
    for (const other of [custB, otherProduct, scopeOf({})]) {
      expect(await repo.get(other, record.id)).toBeUndefined();
      expect(await repo.list(other)).toEqual([]);
    }
    expect((await repo.get(custA, record.id))?.request).toMatchObject({ status: 'succeeded', attemptCount: 1 });
  });

  it('groups by dimensions and reports across customers only for product-wide scopes', async () => {
    await append(
      usageRecord(),
      usageRecord(),
      usageRecord({ customerTenantId: 'cust-b', credentialOwnerCustomerId: 'cust-b' }),
    );
    const byCustomer = await repo.summary({ kind: 'product', productTenantId: 'p1', includeResources: true }, period, [
      'customer',
    ]);
    expect(Object.fromEntries(byCustomer.map((r) => [r.group.customer, r.requests]))).toEqual({
      'cust-a': 2,
      'cust-b': 1,
    });
    const one = await repo.summary(
      { kind: 'customer', productTenantId: 'p1', customerTenantId: 'cust-b', includeResources: false },
      period,
      ['model', 'payer'],
    );
    expect(one).toEqual([
      expect.objectContaining({ group: { model: 'openai/gpt-4o-mini', payer: 'provider_direct' }, requests: 1 }),
    ]);
    expect(await repo.summary({ kind: 'exact', scope: scopeOf({}) }, period, [])).toEqual([
      expect.objectContaining({ requests: 0 }),
    ]);
  });

  it('keeps the ledger append-only and enforces cost provenance and billing period format', async () => {
    const record = usageRecord();
    await append(record);
    await expect(
      database.client.query("update ai_requests set cost_source = 'x' where id = $1", [record.id]),
    ).rejects.toThrow(/append-only/);

    // Constraints, checked on copies of a valid row.
    await database.client.query('create temp table copy as select * from ai_requests where id = $1', [record.id]);
    const insertCopy = (set: string) =>
      database.client.exec(
        `update copy set id = gen_random_uuid(), ${set}; insert into ai_requests select * from copy;`,
      );
    await expect(insertCopy('cost_micros = 100')).rejects.toThrow();
    await expect(insertCopy("billing_period = 'October'")).rejects.toThrow();
    await insertCopy("cost_micros = 100, cost_currency = 'USD', cost_source = 'provider_reported'");
  });
});
