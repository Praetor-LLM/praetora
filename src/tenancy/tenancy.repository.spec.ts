import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../test/support/database.js';
import { INSTALLATION_SCOPE, organizationScope, reportProductId } from './administrative-scope.js';
import { PostgresTenancyDirectory } from './postgres-tenancy-directory.js';
import { TenancyRepository } from './tenancy.repository.js';
import { ProductLevelScopeRequiredError, tenantScopeFromContext, trustedProductScope } from './tenant-scope.js';

describe('TenancyRepository (PostgreSQL)', () => {
  let database: TestDatabase;
  let repo: TenancyRepository;
  const p1 = trustedProductScope('p1');
  const p2 = trustedProductScope('p2');

  beforeEach(async () => {
    database = await createTestDatabase();
    repo = new TenancyRepository(database.db);
    await repo.createProductTenant(INSTALLATION_SCOPE, 'p1');
    await repo.createProductTenant(INSTALLATION_SCOPE, 'p2');
    // The same customer ID under two products names two unrelated tenants.
    await repo.createCustomerTenant(p1, { id: 'shared-id', parentCustomerTenantId: null });
    await repo.createCustomerTenant(p2, { id: 'shared-id', parentCustomerTenantId: null });
    await repo.createCustomerTenant(p2, { id: 'only-p2', parentCustomerTenantId: null });
  });

  afterEach(async () => {
    await database.close();
  });

  describe('administrative authority', () => {
    it('rejects missing or fabricated authority before querying or creating', async () => {
      // @ts-expect-error the installation must be explicitly selected
      await expect(repo.listProductTenants()).rejects.toThrow('Explicit administrative scope required');
      // @ts-expect-error a raw installation claim cannot mint authority
      await expect(repo.getProductTenant({ kind: 'installation' }, 'p1')).rejects.toThrow(
        'Explicit administrative scope required',
      );
      // @ts-expect-error a missing owner cannot silently choose default
      await expect(repo.tryCreateProduct(undefined, 'unowned')).rejects.toThrow(
        'Explicit administrative scope required',
      );
      // @ts-expect-error unscoped updates must fail at compile time and at runtime
      await expect(repo.setProductTenantStatus(undefined, 'p1', 'suspended')).rejects.toThrow(
        'Explicit administrative scope required',
      );
      expect(() => organizationScope('bad id')).toThrow('Invalid organization ID');
      expect(await repo.getProductTenant(INSTALLATION_SCOPE, 'unowned')).toBeUndefined();
      expect((await repo.getProductTenant(INSTALLATION_SCOPE, 'p1'))?.status).toBe('active');
    });

    it('filters by owner for reads, creation and status changes and keeps installation enumeration explicit', async () => {
      await database.client.query("insert into organizations(id) values ('second')");
      const second = organizationScope('second');
      const created = await repo.tryCreateProduct(second, 'p3');
      const hostedId = created!.product.id;
      expect(hostedId).not.toBe('p3');
      expect(created?.product.alias).toBe('p3');
      expect(created?.scope).toEqual(trustedProductScope(hostedId));
      expect((await repo.listProductTenants(second)).map((p) => p.id)).toEqual([hostedId]);
      expect((await repo.listProductTenants(INSTALLATION_SCOPE)).map((p) => p.id)).toEqual(
        ['p1', 'p2', hostedId].sort(),
      );
      expect(await repo.resolveProduct(second, 'p1')).toBeUndefined();
      expect(await repo.setProductTenantStatus(second, 'p1', 'suspended')).toBeUndefined();
      expect((await repo.setProductTenantStatus(second, hostedId, 'suspended'))?.product.status).toBe('suspended');
      expect((await repo.getProductTenant(INSTALLATION_SCOPE, 'p1'))?.status).toBe('active');
      expect(await repo.consoleProducts({ kind: 'delegated', organizations: [], products: [] })).toEqual([]);
      expect(await repo.consoleProducts(INSTALLATION_SCOPE)).toHaveLength(3);
      const other = await repo.tryCreateProduct(organizationScope('default'), 'P3');
      expect(other?.product.alias).toBe('p3');
      expect(other?.product.id).not.toBe(hostedId);
    });

    it('rejects customer scope for cross-customer reporting', () => {
      const customer = tenantScopeFromContext({
        productTenantId: 'p1',
        customerTenantId: 'shared-id',
        resourceScope: null,
        scopes: [],
      });
      expect(() => reportProductId(customer)).toThrow(ProductLevelScopeRequiredError);
      expect(reportProductId(p1)).toBe('p1');
      expect(reportProductId(INSTALLATION_SCOPE)).toBeNull();
    });
  });

  describe('cross-product isolation', () => {
    it('reads only the caller product rows', async () => {
      expect(await repo.getCustomerTenant(p1, 'only-p2')).toBeUndefined();
      expect((await repo.getCustomerTenant(p1, 'shared-id'))?.productTenantId).toBe('p1');
      expect((await repo.listCustomerTenants(p1)).map((c) => c.id)).toEqual(['shared-id']);
    });

    it('cannot update another product customer', async () => {
      expect(await repo.setCustomerTenantStatus(p1, 'only-p2', 'suspended')).toBe(false);
      expect((await repo.getCustomerTenant(p2, 'only-p2'))?.status).toBe('active');
      await repo.setCustomerTenantStatus(p1, 'shared-id', 'suspended');
      expect((await repo.getCustomerTenant(p2, 'shared-id'))?.status).toBe('active');
    });

    it('cannot delete another product customer', async () => {
      expect(await repo.deleteCustomerTenant(p1, 'only-p2')).toBe(false);
      expect(await repo.getCustomerTenant(p2, 'only-p2')).toBeDefined();
      expect(await repo.deleteCustomerTenant(p1, 'shared-id')).toBe(true);
      expect(await repo.getCustomerTenant(p2, 'shared-id')).toBeDefined();
    });

    it('cannot use another product customer as a parent', async () => {
      await expect(repo.createCustomerTenant(p1, { id: 'child', parentCustomerTenantId: 'only-p2' })).rejects.toThrow();
    });

    it('lists, matches and deletes grants per product only', async () => {
      const grant = await repo.createGrant(p2, {
        granteeCustomerTenantId: 'only-p2',
        targetCustomerTenantId: '*',
        includeResourceScoped: false,
        actions: ['jobs:read'],
      });
      expect(await repo.listGrants(p1, 'only-p2')).toEqual([]);
      expect(await repo.deleteGrant(p1, grant.id)).toBe(false);
      expect(await repo.listGrants(p2, 'only-p2')).toHaveLength(1);
      expect(await repo.deleteGrant(p2, grant.id)).toBe(true);
    });

    it('rejects a grant whose grantee belongs to another product', async () => {
      await expect(
        repo.createGrant(p1, {
          granteeCustomerTenantId: 'only-p2',
          targetCustomerTenantId: null,
          includeResourceScoped: false,
          actions: ['jobs:read'],
        }),
      ).rejects.toThrow();
    });
  });

  describe('product-level scope required for control-plane writes', () => {
    const customerScope = tenantScopeFromContext({
      productTenantId: 'p1',
      customerTenantId: 'shared-id',
      resourceScope: null,
      scopes: [],
    });

    it.each([
      [
        'createCustomerTenant',
        () => repo.createCustomerTenant(customerScope, { id: 'x', parentCustomerTenantId: null }),
      ],
      ['listCustomerTenants', () => repo.listCustomerTenants(customerScope)],
      ['setCustomerTenantStatus', () => repo.setCustomerTenantStatus(customerScope, 'shared-id', 'suspended')],
      ['deleteCustomerTenant', () => repo.deleteCustomerTenant(customerScope, 'shared-id')],
      ['deleteGrant', () => repo.deleteGrant(customerScope, '00000000-0000-0000-0000-000000000000')],
    ])('%s rejects a customer-level scope', async (_name, call) => {
      await expect(call()).rejects.toBeInstanceOf(ProductLevelScopeRequiredError);
    });
  });

  describe('integrity', () => {
    it('blocks deleting a customer that still has children, and cascades its grants', async () => {
      await repo.createCustomerTenant(p1, { id: 'kid', parentCustomerTenantId: 'shared-id' });
      await expect(repo.deleteCustomerTenant(p1, 'shared-id')).rejects.toThrow();
      await repo.createGrant(p1, {
        granteeCustomerTenantId: 'kid',
        targetCustomerTenantId: null,
        includeResourceScoped: false,
        actions: ['jobs:read'],
      });
      expect(await repo.deleteCustomerTenant(p1, 'kid')).toBe(true);
      expect(await repo.listGrants(p1, 'kid')).toEqual([]);
    });

    it('blocks deleting a product tenant that still has customers', async () => {
      await expect(database.client.query("delete from product_tenants where id = 'p2'")).rejects.toThrow();
    });

    it('rejects invalid statuses and empty grant actions at the database level', async () => {
      await expect(database.client.query("update product_tenants set status = 'deleted'")).rejects.toThrow();
      await expect(
        repo.createGrant(p1, {
          granteeCustomerTenantId: null,
          targetCustomerTenantId: null,
          includeResourceScoped: false,
          actions: [],
        }),
      ).rejects.toThrow();
    });
  });

  it('backs the TenancyDirectory port with product-scoped lookups', async () => {
    const directory = new PostgresTenancyDirectory(repo);
    expect(await directory.getProductTenant('p1')).toEqual({ id: 'p1', status: 'active' });
    expect(await directory.getCustomerTenant('p1', 'only-p2')).toBeUndefined();
    expect(await directory.getCustomerTenant('p2', 'only-p2')).toMatchObject({ productTenantId: 'p2' });
    await repo.createGrant(p1, {
      granteeCustomerTenantId: null,
      targetCustomerTenantId: '*',
      includeResourceScoped: true,
      actions: ['usage:read'],
    });
    expect(await directory.listGrants('p1', null)).toHaveLength(1);
    expect(await directory.listGrants('p2', null)).toEqual([]);
  });
});
