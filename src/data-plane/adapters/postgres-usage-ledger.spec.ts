import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../test/support/database.js';
import { INSTALLATION_SCOPE, TenancyRepository, trustedProductScope } from '../../tenancy/index.js';
import { type AdmissionRequest } from '../core/ports.js';
import { aiIdempotencyKeys, aiInflightLeases } from '../data-plane.schema.js';
import { countLiveLeases, PostgresUsageLedger } from './postgres-usage-ledger.js';

const OPTIONS = { flushMs: 10_000, batchSize: 100, queueLimit: 100, counterCacheMs: 0 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Concurrency leases (ADR 0023): one shared count per scope in the database, so every data-plane
// process enforces the same limit.
describe('PostgresUsageLedger admission (PostgreSQL)', () => {
  let database: TestDatabase;
  // Two writers over one database stand for two data-plane processes.
  let a: PostgresUsageLedger;
  let b: PostgresUsageLedger;

  beforeEach(async () => {
    database = await createTestDatabase();
    const tenancy = new TenancyRepository(database.db);
    for (const p of ['p1', 'p2']) await tenancy.createProductTenant(INSTALLATION_SCOPE, p);
    for (const c of ['cust-a', 'cust-b']) {
      await tenancy.createCustomerTenant(trustedProductScope('p1'), { id: c, parentCustomerTenantId: null });
    }
    a = new PostgresUsageLedger(database, OPTIONS);
    b = new PostgresUsageLedger(database, OPTIONS);
  });

  afterEach(async () => {
    await a.stop();
    await b.stop();
    await database.close();
  });

  const request = (over: Partial<AdmissionRequest> = {}): AdmissionRequest => ({
    requestId: randomUUID(),
    productTenantId: 'p1',
    customerTenantId: 'cust-a',
    concurrency: { product: null, customer: null },
    leaseTtlMs: 60_000,
    idempotency: null,
    ...over,
  });
  const productLimit = (n: number) => ({ product: n, customer: null });
  const customerLimit = (n: number) => ({ product: null, customer: n });
  const leaseRows = () => database.db.select().from(aiInflightLeases);

  it('shares one product limit across processes and frees the slot on release', async () => {
    const first = request({ concurrency: productLimit(2) });
    expect(await a.admit(first)).toEqual({ admitted: true, leased: true });
    expect(await b.admit(request({ concurrency: productLimit(2), customerTenantId: 'cust-b' }))).toEqual({
      admitted: true,
      leased: true,
    });
    expect(await a.admit(request({ concurrency: productLimit(2) }))).toEqual({
      admitted: false,
      reason: 'concurrency',
      level: 'product',
    });
    expect(await b.admit(request({ concurrency: productLimit(2), customerTenantId: null }))).toMatchObject({
      admitted: false,
    });
    await a.releaseLease(first.requestId);
    expect(await b.admit(request({ concurrency: productLimit(2) }))).toMatchObject({ admitted: true });
  });

  it('admits exactly the limit when many requests race on two processes', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? a : b).admit(request({ concurrency: productLimit(5) }))),
    );
    expect(results.filter((r) => r.admitted)).toHaveLength(5);
    expect(await countLiveLeases(database.db, 'p1', null)).toBe(5);
  });

  it('counts a customer limit per customer, and a product limit over all customers', async () => {
    await a.admit(request({ concurrency: customerLimit(1) }));
    expect(await b.admit(request({ concurrency: customerLimit(1) }))).toMatchObject({ level: 'customer' });
    expect(await b.admit(request({ concurrency: customerLimit(1), customerTenantId: 'cust-b' }))).toMatchObject({
      admitted: true,
    });
    // Both levels: the product sees both customers' leases.
    expect(
      await a.admit(request({ concurrency: { product: 2, customer: 5 }, customerTenantId: 'cust-b' })),
    ).toMatchObject({ admitted: false, level: 'product' });
    expect(await countLiveLeases(database.db, 'p1', 'cust-a')).toBe(1);
    expect(await countLiveLeases(database.db, 'p1', null)).toBe(2);
  });

  it("never counts another product's leases", async () => {
    await a.admit(request({ concurrency: productLimit(1) }));
    expect(
      await b.admit(request({ productTenantId: 'p2', customerTenantId: null, concurrency: productLimit(1) })),
    ).toEqual({
      admitted: true,
      leased: true,
    });
    expect(await countLiveLeases(database.db, 'p2', null)).toBe(1);
  });

  it('takes no lease for a scope without a limit', async () => {
    expect(await a.admit(request())).toEqual({ admitted: true, leased: false });
    expect(await leaseRows()).toHaveLength(0);
  });

  it('ignores expired leases (a crashed process) and removes them when the limit is hit', async () => {
    await a.admit(request({ concurrency: productLimit(1), leaseTtlMs: 1 }));
    await sleep(20);
    const live = request({ concurrency: productLimit(1) });
    expect(await b.admit(live)).toMatchObject({ admitted: true });
    expect(await leaseRows()).toHaveLength(2);
    expect(await b.admit(request({ concurrency: productLimit(1) }))).toMatchObject({ admitted: false });
    expect((await leaseRows()).map((r) => r.requestId)).toEqual([live.requestId]);
  });

  it('keeps a renewed lease alive past its first expiry', async () => {
    const long = request({ concurrency: productLimit(1), leaseTtlMs: 100 });
    await a.admit(long);
    await a.renewLease(long.requestId, 60_000);
    await sleep(150);
    expect(await b.admit(request({ concurrency: productLimit(1) }))).toMatchObject({ admitted: false });
  });

  it('claims the idempotency key and the lease together, or neither', async () => {
    const idempotency = { resourceScope: null, idempotencyKey: 'k-1', requestHash: 'h'.repeat(64) };
    const first = request({ concurrency: productLimit(1), idempotency });
    expect(await a.admit(first)).toEqual({ admitted: true, leased: true });
    // Over the limit: refused for concurrency, and the second key is not claimed.
    const other = { ...idempotency, idempotencyKey: 'k-2' };
    expect(await b.admit(request({ concurrency: productLimit(1), idempotency: other }))).toMatchObject({
      reason: 'concurrency',
    });
    expect((await database.db.select().from(aiIdempotencyKeys)).map((k) => k.idempotencyKey)).toEqual(['k-1']);
    await a.releaseLease(first.requestId);
    // A duplicate key takes no lease.
    expect(await b.admit(request({ concurrency: productLimit(1), idempotency }))).toEqual({
      admitted: false,
      reason: 'duplicate',
      requestId: first.requestId,
      sameRequest: true,
    });
    expect(await leaseRows()).toHaveLength(0);
    // Without a limit the claim alone still works.
    expect(await a.admit(request({ idempotency: other }))).toEqual({ admitted: true, leased: false });
  });
});
