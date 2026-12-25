import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditEventRepository } from '../src/audit/index.js';
import { CredentialService } from '../src/credentials/index.js';
import { CREDENTIAL_PROVISIONER, type FakeCredentialProvisioner } from '../src/gateway/index.js';
import { tenantScopeFromContext, trustedProductScope } from '../src/tenancy/index.js';
import { createTestApp } from './support/create-test-app.js';
import { dumpAllRows, type TestDatabase } from './support/database.js';
import { seedTenancy, type SeededTenancy, limitedKeyHeaders } from './support/tenancy-fixtures.js';

// Obviously fake provider keys; each ends in a distinct last four.
const KEY_A = 'sk-test-fake-cust-a-1111';
const KEY_A2 = 'sk-test-fake-cust-a-2222';
const KEY_B = 'sk-test-fake-cust-b-3333';
const KEY_P = 'sk-test-fake-product-4444';
interface CredentialList {
  credentials: { id: string; provider: string }[];
}
const ids = (body: unknown) => (body as CredentialList).credentials.map((c) => c.id);
const ALL_KEYS = [KEY_A, KEY_A2, KEY_B, KEY_P, 'sk-test-fake-retry-5555', 'sk-test-fake-del-6666'];

describe('BYOK credential lifecycle (e2e)', () => {
  let app: NestFastifyApplication;
  let database: TestDatabase;
  let seeded: SeededTenancy;
  let provisioner: FakeCredentialProvisioner;
  const logged: unknown[] = [];

  const as = (key: string, customer?: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${key}`,
    ...(customer !== undefined && { 'x-customer-tenant-id': customer }),
    ...extra,
  });
  const http = () => request(app.getHttpServer());
  const createFor = (customer: string | undefined, apiKey: string, provider = 'openai') =>
    http()
      .post('/v1/credentials')
      .set(as(seeded.keys.full, customer))
      .send({ provider, apiKey, defaultModel: `${provider}/some-model` });

  beforeAll(async () => {
    for (const level of ['log', 'error', 'warn', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    ({ app, database } = await createTestApp());
    seeded = await seedTenancy(app);
    provisioner = app.get<FakeCredentialProvisioner>(CREDENTIAL_PROVISIONER);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  describe('create and read', () => {
    let id: string;

    it('creates a customer credential and never returns the key or gateway reference', async () => {
      const res = await createFor('cust-a', KEY_A).expect(201);
      id = res.body.id as string;
      expect(res.body).toMatchObject({
        provider: 'openai',
        mode: 'customer_byok',
        status: 'active',
        keyHint: '1111',
        customerTenantId: 'cust-a',
        defaultModel: 'openai/some-model',
        lastErrorCode: null,
        rotatedAt: null,
      });
      expect(res.headers['cache-control']).toBe('no-store');
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(KEY_A);
      expect(text).not.toContain('fake-'); // fake gateway reference prefix
      expect(provisioner.credentials.get(id)).toMatchObject({ provider: 'openai', keyHint: '1111' });
    });

    it('lists and reads it in the owner scope without the key', async () => {
      const list = await http().get('/v1/credentials').set(as(seeded.keys.full, 'cust-a')).expect(200);
      expect(list.body.credentials).toHaveLength(1);
      const one = await http().get(`/v1/credentials/${id}`).set(as(seeded.keys.full, 'cust-a')).expect(200);
      expect(one.body.id).toBe(id);
      expect(JSON.stringify([list.body, one.body])).not.toContain(KEY_A);
    });

    it('rejects a second credential for the same owner and provider', async () => {
      const res = await createFor('cust-a', KEY_A2).expect(409);
      expect(res.body.error.code).toBe('credential_exists');
    });

    it('keeps product-level and customer-level credentials separate', async () => {
      const product = await createFor(undefined, KEY_P).expect(201);
      expect(product.body).toMatchObject({ customerTenantId: null, keyHint: '4444' });
      const list = await http().get('/v1/credentials').set(as(seeded.keys.full)).expect(200);
      expect(ids(list.body)).toEqual([product.body.id]);
    });

    it('validates input without echoing the submitted key', async () => {
      for (const body of [
        { provider: 'azure-openai', apiKey: KEY_B },
        { provider: 'openai', apiKey: 'short' },
        { provider: 'openai', apiKey: `${KEY_B} with spaces` },
        { provider: 'openai', apiKey: KEY_B, productTenantId: 'p2' },
        { provider: 'openai', apiKey: KEY_B, defaultModel: '@openai-prod/gpt-4o' },
      ]) {
        const res = await http().post('/v1/credentials').set(as(seeded.keys.full, 'cust-b')).send(body).expect(400);
        expect(res.body.error.code).toBe('validation_failed');
        expect(JSON.stringify(res.body)).not.toContain(KEY_B);
      }
    });

    it('requires credential scopes and refuses resource-scoped callers', async () => {
      await http().get('/v1/credentials').expect(401);
      const limited = await http().get('/v1/credentials').set(limitedKeyHeaders(seeded)).expect(403);
      expect(limited.body.error.code).toBe('insufficient_scope');
      const scoped = await http()
        .get('/v1/credentials')
        .set(as(seeded.keys.full, 'cust-a', { 'x-resource-type': 'collection', 'x-resource-id': 'c1' }))
        .expect(400);
      expect(scoped.body.error.code).toBe('credential_scope_not_supported');
    });
  });

  describe('cross-tenant isolation', () => {
    let id: string;

    beforeAll(async () => {
      id = (await createFor('cust-b', KEY_B).expect(201)).body.id as string;
    });

    const intruders = () => [
      { name: 'sibling customer', headers: as(seeded.keys.full, 'cust-a') },
      { name: 'child customer', headers: as(seeded.keys.full, 'cust-a-child') },
      { name: 'product level', headers: as(seeded.keys.full) },
      { name: 'other product', headers: as(seeded.keys.otherProduct) },
      { name: 'other product customer', headers: as(seeded.keys.otherProduct, 'cust-x') },
    ];

    it('cannot read, list, rotate, disable, enable or delete another tenant’s credential', async () => {
      for (const { name, headers } of intruders()) {
        const attempts = [
          () => http().get(`/v1/credentials/${id}`).set(headers),
          () => http().post(`/v1/credentials/${id}/rotate`).set(headers).send({ apiKey: 'sk-test-fake-intruder-9999' }),
          () => http().post(`/v1/credentials/${id}/disable`).set(headers),
          () => http().post(`/v1/credentials/${id}/enable`).set(headers),
          () => http().post(`/v1/credentials/${id}/zero-retention-attestation`).set(headers).send({ confirm: true }),
          () => http().delete(`/v1/credentials/${id}/zero-retention-attestation`).set(headers),
          () => http().delete(`/v1/credentials/${id}`).set(headers),
        ];
        for (const attempt of attempts) {
          const res = await attempt();
          expect(res.status, name).toBe(404);
          expect(res.body.error.code).toBe('not_found');
        }
        const list = await http().get('/v1/credentials').set(headers).expect(200);
        expect(ids(list.body)).not.toContain(id);
      }
      const owner = await http().get(`/v1/credentials/${id}`).set(as(seeded.keys.full, 'cust-b')).expect(200);
      expect(owner.body).toMatchObject({ status: 'active', keyHint: '3333', rotatedAt: null });
      expect(provisioner.credentials.get(id)?.rotations).toBe(0);
    });

    it('never resolves another tenant’s credential for routing', async () => {
      const service = app.get(CredentialService);
      const ctx = (customerTenantId: string | null) =>
        tenantScopeFromContext({ productTenantId: 'p1', customerTenantId, resourceScope: null, scopes: [] });
      expect(await service.findActive(ctx('cust-b'), 'openai')).toMatchObject({
        credentialId: id,
        mode: 'customer_byok',
      });
      expect(await service.findActive(ctx('cust-a-child'), 'openai')).toBeUndefined();
      expect(await service.findActive(trustedProductScope('p2'), 'openai')).toBeUndefined();
    });
  });

  describe('rotation, invalid keys, disable and enable', () => {
    let id: string;
    const custA = () => as(seeded.keys.full, 'cust-a');

    beforeAll(async () => {
      const list = await http().get('/v1/credentials').set(custA()).expect(200);
      id = list.body.credentials[0].id as string;
    });

    it('rotates the key, keeps the ID and updates the hint', async () => {
      const res = await http().post(`/v1/credentials/${id}/rotate`).set(custA()).send({ apiKey: KEY_A2 }).expect(200);
      expect(res.body).toMatchObject({ id, status: 'active', keyHint: '2222' });
      expect(res.body.rotatedAt).toEqual(expect.any(String));
      expect(JSON.stringify(res.body)).not.toContain(KEY_A2);
      expect(provisioner.credentials.get(id)).toMatchObject({ keyHint: '2222', rotations: 1 });
    });

    it('marks a credential invalid when the provider rejects it, and rotation repairs it', async () => {
      const service = app.get(CredentialService);
      const ref = await service.findActive(
        tenantScopeFromContext({ productTenantId: 'p1', customerTenantId: 'cust-a', resourceScope: null, scopes: [] }),
        'openai',
      );
      await service.markInvalid(ref!, 'corr-invalid');
      const invalid = await http().get(`/v1/credentials/${id}`).set(custA()).expect(200);
      expect(invalid.body).toMatchObject({ status: 'invalid', lastErrorCode: 'provider_rejected_key' });
      expect(
        await service.findActive(
          tenantScopeFromContext({
            productTenantId: 'p1',
            customerTenantId: 'cust-a',
            resourceScope: null,
            scopes: [],
          }),
          'openai',
        ),
      ).toBeUndefined();

      const repaired = await http()
        .post(`/v1/credentials/${id}/rotate`)
        .set(custA())
        .send({ apiKey: KEY_A })
        .expect(200);
      expect(repaired.body).toMatchObject({ status: 'active', lastErrorCode: null, keyHint: '1111' });
    });

    it('keeps the credential unchanged when rotation fails at the gateway', async () => {
      provisioner.failNext('rotate', 'rate_limited');
      const res = await http().post(`/v1/credentials/${id}/rotate`).set(custA()).send({ apiKey: KEY_A2 }).expect(503);
      expect(res.body.error).toMatchObject({ code: 'gateway_unavailable', retryable: true });
      const after = await http().get(`/v1/credentials/${id}`).set(custA()).expect(200);
      expect(after.body).toMatchObject({ status: 'active', keyHint: '1111' });
    });

    it('disables and re-enables, refusing invalid transitions', async () => {
      await http()
        .post(`/v1/credentials/${id}/disable`)
        .set(custA())
        .expect(200, /"status":"disabled"/);
      const twice = await http().post(`/v1/credentials/${id}/disable`).set(custA()).expect(409);
      expect(twice.body.error.code).toBe('credential_state_conflict');
      await http()
        .post(`/v1/credentials/${id}/rotate`)
        .set(custA())
        .send({ apiKey: KEY_A2 })
        .expect(200, /"status":"disabled"/);
      await http()
        .post(`/v1/credentials/${id}/enable`)
        .set(custA())
        .expect(200, /"status":"active"/);
      await http().post(`/v1/credentials/${id}/enable`).set(custA()).expect(409);
    });
  });

  describe('zero retention attestation (ADR 0027)', () => {
    let id: string;
    const custA = () => as(seeded.keys.full, 'cust-a');
    const url = () => `/v1/credentials/${id}/zero-retention-attestation`;

    beforeAll(async () => {
      const list = await http().get('/v1/credentials').set(custA()).expect(200);
      id = list.body.credentials[0].id as string;
    });

    it('needs an explicit confirmation, then records who attested and when', async () => {
      await http().post(url()).set(custA()).send({}).expect(400);
      await http().post(url()).set(custA()).send({ confirm: false }).expect(400);
      const before = await http().get(`/v1/credentials/${id}`).set(custA()).expect(200);
      expect(before.body.zeroRetentionAttestedAt).toBeNull();
      const res = await http().post(url()).set(custA()).send({ confirm: true }).expect(200);
      expect(res.body.zeroRetentionAttestedAt).toEqual(expect.any(String));
      expect(JSON.stringify(res.body)).not.toMatch(/gateway|sk-test/i);
    });

    it('is cleared by rotation, because the new key may belong to another provider account', async () => {
      await http().post(url()).set(custA()).send({ confirm: true }).expect(200);
      const rotated = await http().post(`/v1/credentials/${id}/rotate`).set(custA()).send({ apiKey: KEY_A2 });
      expect(rotated.status).toBe(200);
      expect(rotated.body.zeroRetentionAttestedAt).toBeNull();
    });

    it('can be revoked, and refuses a credential that is not active', async () => {
      await http().post(url()).set(custA()).send({ confirm: true }).expect(200);
      const revoked = await http().delete(url()).set(custA()).expect(200);
      expect(revoked.body.zeroRetentionAttestedAt).toBeNull();
      await http().post(`/v1/credentials/${id}/disable`).set(custA()).expect(200);
      await http().post(url()).set(custA()).send({ confirm: true }).expect(409);
      await http().post(`/v1/credentials/${id}/enable`).set(custA()).expect(200);
    });

    it('requires the credentials:manage scope', async () => {
      await http().post(url()).set(limitedKeyHeaders(seeded)).send({ confirm: true }).expect(403);
    });
  });

  describe('partial failures, retries and deletion', () => {
    it('records a failed provisioning and completes it on retry with the same ID', async () => {
      provisioner.failNext('provision', 'unavailable', { partial: true });
      const failed = await createFor('cust-b', 'sk-test-fake-retry-5555', 'anthropic').expect(503);
      expect(failed.body.error).toMatchObject({ code: 'gateway_unavailable', retryable: true });
      const list = await http().get('/v1/credentials').set(as(seeded.keys.full, 'cust-b')).expect(200);
      const row = (list.body as CredentialList).credentials.find((c) => c.provider === 'anthropic')!;
      expect(row).toMatchObject({ status: 'failed', lastErrorCode: 'provisioning_unavailable', keyHint: null });

      const retried = await createFor('cust-b', 'sk-test-fake-retry-5555', 'anthropic').expect(201);
      expect(retried.body).toMatchObject({ id: row.id, status: 'active', keyHint: '5555', lastErrorCode: null });
    });

    it('reports platform-side gateway failures as 502 without retry', async () => {
      provisioner.failNext('provision', 'unauthorized');
      const res = await createFor('cust-b', 'sk-test-fake-retry-5555', 'google').expect(502);
      expect(res.body.error).toMatchObject({ code: 'credential_provisioning_failed', retryable: false });
    });

    it('resumes an interrupted deletion and then forgets the credential', async () => {
      const created = await createFor('cust-a', 'sk-test-fake-del-6666', 'mistral').expect(201);
      const id = created.body.id as string;
      provisioner.failNext('deprovision', 'unavailable');
      await http().delete(`/v1/credentials/${id}`).set(as(seeded.keys.full, 'cust-a')).expect(503);
      const stuck = await http().get(`/v1/credentials/${id}`).set(as(seeded.keys.full, 'cust-a')).expect(200);
      expect(stuck.body).toMatchObject({ status: 'deleting', lastErrorCode: 'provisioning_unavailable' });

      await http().delete(`/v1/credentials/${id}`).set(as(seeded.keys.full, 'cust-a')).expect(204);
      await http().get(`/v1/credentials/${id}`).set(as(seeded.keys.full, 'cust-a')).expect(404);
      expect(provisioner.credentials.has(id)).toBe(false);
    });

    it('reconciles interrupted provisioning and stuck deletions', async () => {
      const service = app.get(CredentialService);
      const created = await createFor('cust-a', 'sk-test-fake-del-6666', 'mistral').expect(201);
      const google = await createFor('cust-a', 'sk-test-fake-del-6666', 'google').expect(201);
      await database.client.query(
        "update ai_credentials set status = 'provisioning', updated_at = now() - interval '1 hour' where id = $1",
        [google.body.id],
      );
      await database.client.query(
        "update ai_credentials set status = 'deleting', updated_at = now() - interval '1 hour' where id = $1",
        [created.body.id],
      );
      const report = await service.reconcile();
      expect(report).toEqual({ markedFailed: 1, deprovisioned: 1, errors: 0 });
      await http().get(`/v1/credentials/${created.body.id}`).set(as(seeded.keys.full, 'cust-a')).expect(404);
      const interrupted = await http()
        .get(`/v1/credentials/${google.body.id}`)
        .set(as(seeded.keys.full, 'cust-a'))
        .expect(200);
      expect(interrupted.body).toMatchObject({ status: 'failed', lastErrorCode: 'provisioning_interrupted' });
    });
  });

  describe('secrets never persist', () => {
    it('audits every lifecycle change without key material', async () => {
      const events = await app.get(AuditEventRepository).list(
        tenantScopeFromContext({
          productTenantId: 'p1',
          customerTenantId: 'cust-a',
          resourceScope: null,
          scopes: [],
        }),
        { limit: 500 },
      );
      const actions = new Set(events.map((e) => e.action));
      for (const action of [
        'credential.created',
        'credential.rotated',
        'credential.disabled',
        'credential.enabled',
        'credential.deleted',
        'credential.marked_invalid',
      ]) {
        expect(actions.has(action), action).toBe(true);
      }
      expect(events.find((e) => e.action === 'credential.created')).toMatchObject({
        targetType: 'credential',
        apiKeyId: seeded.keyIds.full,
        metadata: { provider: expect.any(String), mode: 'customer_byok' },
      });
    });

    it('stores no raw key anywhere in the database', async () => {
      const dump = await dumpAllRows(database);
      for (const key of ALL_KEYS) expect(dump).not.toContain(key);
    });

    it('logs no raw key', () => {
      // The gateway failures above were logged as 5xx errors, so there is something to check.
      expect(logged.length).toBeGreaterThan(0);
      const rendered = inspect(logged, { depth: 10 });
      for (const key of ALL_KEYS) expect(rendered).not.toContain(key);
    });
  });
});
