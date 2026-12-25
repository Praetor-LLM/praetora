import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthorizationService } from './authorization.service.js';
import { InMemoryTenancyDirectory } from './tenancy-directory.js';
import { type AccessContext, type OwnerScope, type PlatformAction, type ResourceScope } from './tenancy.types.js';

const ALL: PlatformAction[] = ['documents:read', 'jobs:read', 'usage:read'];
const res = (id: string): ResourceScope => ({ type: 'collection', id });

const ctx = (over: Partial<AccessContext> = {}): AccessContext => ({
  productTenantId: 'p1',
  customerTenantId: 'cust-a',
  resourceScope: null,
  scopes: ALL,
  ...over,
});
const owner = (over: Partial<OwnerScope> = {}): OwnerScope => ({
  productTenantId: 'p1',
  customerTenantId: 'cust-a',
  resourceScope: null,
  ...over,
});

describe('AuthorizationService', () => {
  let directory: InMemoryTenancyDirectory;
  let authz: AuthorizationService;

  beforeEach(() => {
    directory = new InMemoryTenancyDirectory();
    directory.replace({
      productTenants: [
        { id: 'p1', status: 'active' },
        { id: 'p2', status: 'active' },
      ],
      customerTenants: [
        { id: 'cust-a', productTenantId: 'p1', parentCustomerTenantId: null, status: 'active' },
        { id: 'cust-a-child', productTenantId: 'p1', parentCustomerTenantId: 'cust-a', status: 'active' },
        { id: 'cust-b', productTenantId: 'p1', parentCustomerTenantId: null, status: 'active' },
      ],
      grants: [],
    });
    authz = new AuthorizationService(directory);
  });

  describe('scopes', () => {
    it('denies an action the key does not carry, even on own data', async () => {
      await expect(authz.authorize(ctx({ scopes: ['jobs:read'] }), 'documents:read', owner())).resolves.toEqual({
        allowed: false,
        reason: 'missing_scope',
      });
    });

    it('allows a scoped action without a target record', async () => {
      await expect(authz.authorize(ctx(), 'documents:read')).resolves.toEqual({ allowed: true });
    });
  });

  describe('exact scope match', () => {
    it('allows own customer data', async () => {
      await expect(authz.authorize(ctx(), 'documents:read', owner())).resolves.toEqual({ allowed: true });
    });

    it('allows own resource-scoped data when acting in that resource', async () => {
      const decision = await authz.authorize(
        ctx({ resourceScope: res('r1') }),
        'documents:read',
        owner({ resourceScope: res('r1') }),
      );
      expect(decision.allowed).toBe(true);
    });

    it('allows product-level data for a product-level caller', async () => {
      const decision = await authz.authorize(
        ctx({ customerTenantId: null }),
        'documents:read',
        owner({ customerTenantId: null }),
      );
      expect(decision.allowed).toBe(true);
    });
  });

  describe('cross-tenant denial', () => {
    it('denies another product tenant, even with a matching customer ID', async () => {
      await expect(authz.authorize(ctx(), 'documents:read', owner({ productTenantId: 'p2' }))).resolves.toEqual({
        allowed: false,
        reason: 'cross_product',
      });
    });

    it('denies a sibling customer tenant', async () => {
      await expect(authz.authorize(ctx(), 'documents:read', owner({ customerTenantId: 'cust-b' }))).resolves.toEqual({
        allowed: false,
        reason: 'cross_customer',
      });
    });

    it('denies a different resource scope', async () => {
      await expect(
        authz.authorize(ctx({ resourceScope: res('r1') }), 'documents:read', owner({ resourceScope: res('r2') })),
      ).resolves.toEqual({ allowed: false, reason: 'cross_resource' });
    });

    it('denies a resource-scoped caller access to customer-level data', async () => {
      await expect(authz.authorize(ctx({ resourceScope: res('r1') }), 'documents:read', owner())).resolves.toEqual({
        allowed: false,
        reason: 'cross_resource',
      });
    });
  });

  describe('hierarchy grants nothing without an explicit policy', () => {
    it('denies parent → child', async () => {
      await expect(authz.authorize(ctx(), 'jobs:read', owner({ customerTenantId: 'cust-a-child' }))).resolves.toEqual({
        allowed: false,
        reason: 'cross_customer',
      });
    });

    it('denies child → parent', async () => {
      await expect(authz.authorize(ctx({ customerTenantId: 'cust-a-child' }), 'jobs:read', owner())).resolves.toEqual({
        allowed: false,
        reason: 'cross_customer',
      });
    });

    it('denies product → customer', async () => {
      await expect(authz.authorize(ctx({ customerTenantId: null }), 'usage:read', owner())).resolves.toEqual({
        allowed: false,
        reason: 'cross_customer',
      });
    });

    it('denies customer → its own resource-scoped data without a resource scope', async () => {
      await expect(authz.authorize(ctx(), 'documents:read', owner({ resourceScope: res('r1') }))).resolves.toEqual({
        allowed: false,
        reason: 'cross_resource',
      });
    });
  });

  describe('explicit grants', () => {
    it('allows parent → child only for granted actions', async () => {
      directory.replace({
        productTenants: [],
        customerTenants: [],
        grants: [
          {
            productTenantId: 'p1',
            granteeCustomerTenantId: 'cust-a',
            targetCustomerTenantId: 'cust-a-child',
            includeResourceScoped: false,
            actions: ['jobs:read'],
          },
        ],
      });
      const child = owner({ customerTenantId: 'cust-a-child' });
      expect((await authz.authorize(ctx(), 'jobs:read', child)).allowed).toBe(true);
      expect((await authz.authorize(ctx(), 'documents:read', child)).allowed).toBe(false);
      // The grant does not extend to resource-scoped records or to other customers.
      expect((await authz.authorize(ctx(), 'jobs:read', { ...child, resourceScope: res('r1') })).allowed).toBe(false);
      expect((await authz.authorize(ctx(), 'jobs:read', owner({ customerTenantId: 'cust-b' }))).allowed).toBe(false);
    });

    it("lets a product-level caller read every customer's data with a '*' grant, but not product-level data", async () => {
      directory.replace({
        productTenants: [],
        customerTenants: [],
        grants: [
          {
            productTenantId: 'p1',
            granteeCustomerTenantId: null,
            targetCustomerTenantId: '*',
            includeResourceScoped: true,
            actions: ['usage:read'],
          },
        ],
      });
      const productCaller = ctx({ customerTenantId: null, scopes: ['usage:read'] });
      expect((await authz.authorize(productCaller, 'usage:read', owner({ customerTenantId: 'cust-b' }))).allowed).toBe(
        true,
      );
      expect((await authz.authorize(productCaller, 'usage:read', owner({ resourceScope: res('r9') }))).allowed).toBe(
        true,
      );
      // Another product's data stays out of reach.
      expect((await authz.authorize(productCaller, 'usage:read', owner({ productTenantId: 'p2' }))).allowed).toBe(
        false,
      );
    });

    it('ignores grants of another product or another grantee', async () => {
      directory.replace({
        productTenants: [],
        customerTenants: [],
        grants: [
          {
            productTenantId: 'p2',
            granteeCustomerTenantId: 'cust-a',
            targetCustomerTenantId: 'cust-b',
            includeResourceScoped: true,
            actions: ['jobs:read'],
          },
          {
            productTenantId: 'p1',
            granteeCustomerTenantId: 'cust-a-child',
            targetCustomerTenantId: 'cust-b',
            includeResourceScoped: true,
            actions: ['jobs:read'],
          },
        ],
      });
      expect((await authz.authorize(ctx(), 'jobs:read', owner({ customerTenantId: 'cust-b' }))).allowed).toBe(false);
    });

    it('never lets resource-scoped callers use grants', async () => {
      directory.replace({
        productTenants: [],
        customerTenants: [],
        grants: [
          {
            productTenantId: 'p1',
            granteeCustomerTenantId: 'cust-a',
            targetCustomerTenantId: 'cust-b',
            includeResourceScoped: true,
            actions: ['jobs:read'],
          },
        ],
      });
      const decision = await authz.authorize(
        ctx({ resourceScope: res('r1') }),
        'jobs:read',
        owner({ customerTenantId: 'cust-b' }),
      );
      expect(decision.allowed).toBe(false);
    });
  });

  describe('authorizeOrThrow', () => {
    it('maps a missing scope to 403 insufficient_scope', async () => {
      const error = await authz.authorizeOrThrow(ctx({ scopes: [] }), 'jobs:read').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({ code: 'insufficient_scope' });
    });

    it('maps cross-tenant denials to 404 not_found', async () => {
      const error = await authz
        .authorizeOrThrow(ctx(), 'jobs:read', owner({ productTenantId: 'p2' }))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toMatchObject({ code: 'not_found' });
    });

    it('resolves when allowed', async () => {
      await expect(authz.authorizeOrThrow(ctx(), 'jobs:read', owner())).resolves.toBeUndefined();
    });
  });
});
