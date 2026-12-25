import { ResourceAllocation, type AdminRepository } from '../admin-auth/index.js';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { type AuditEventRepository } from '../audit/index.js';
import { type RequestContext } from '../platform-auth/index.js';
import { type AuthorizationService, PLATFORM_ACTIONS, type TenancyRepository } from '../tenancy/index.js';
import { CustomerService } from './customer.service.js';

const ctx = (over: Partial<RequestContext> = {}): RequestContext => ({
  productTenantId: 'p1',
  customerTenantId: null,
  resourceScope: null,
  scopes: PLATFORM_ACTIONS,
  correlationId: 'corr-1',
  environment: 'test',
  principal: { kind: 'product_api_key', apiKeyId: 'k'.repeat(24) },
  actorId: null,
  ...over,
});

function service(createError?: unknown) {
  const tenancy = {
    getCustomerTenant: vi.fn().mockResolvedValue(undefined),
    createCustomerTenant: vi.fn((_scope: unknown, input: { id: string; parentCustomerTenantId: string | null }) =>
      createError !== undefined
        ? Promise.reject(createError as Error)
        : Promise.resolve({ ...input, productTenantId: 'p1', status: 'active' }),
    ),
  };
  const authz = { authorizeOrThrow: vi.fn().mockResolvedValue(undefined) };
  const audit = { append: vi.fn().mockResolvedValue(undefined) };
  const svc = new CustomerService(
    tenancy as unknown as TenancyRepository,
    authz as unknown as AuthorizationService,
    audit as unknown as AuditEventRepository,
    new ResourceAllocation(tenancy as unknown as TenancyRepository, {} as AdminRepository, {}),
  );
  return { svc, tenancy, authz, audit };
}

describe('CustomerService', () => {
  it('maps a unique violation from a concurrent insert to customer_exists, wrapped or not', async () => {
    for (const error of [{ code: '23505' }, Object.assign(new Error('query failed'), { cause: { code: '23505' } })]) {
      const { svc, audit } = service(error);
      const err = await svc.create(ctx(), { id: 'race', parentCustomerTenantId: null }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({ code: 'customer_exists' });
      expect(audit.append).not.toHaveBeenCalled();
    }
  });

  it('rethrows other database errors unchanged', async () => {
    const boom = Object.assign(new Error('connection lost'), { code: '08006' });
    const { svc } = service(boom);
    await expect(svc.create(ctx(), { id: 'x', parentCustomerTenantId: null })).rejects.toBe(boom);
  });

  it('checks the scope before anything else and touches no data when it is missing', async () => {
    const { svc, tenancy, authz } = service();
    authz.authorizeOrThrow.mockRejectedValueOnce(new ForbiddenException({ code: 'insufficient_scope' }));
    await expect(svc.create(ctx(), { id: 'x', parentCustomerTenantId: null })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(authz.authorizeOrThrow).toHaveBeenCalledWith(expect.anything(), 'customers:manage');
    expect(tenancy.getCustomerTenant).not.toHaveBeenCalled();
    expect(tenancy.createCustomerTenant).not.toHaveBeenCalled();
  });

  it('writes in the caller product scope and audits without customer data', async () => {
    const { svc, tenancy, audit } = service();
    await svc.create(ctx({ actorId: 'user-1' }), { id: 'acme', parentCustomerTenantId: null });
    expect(tenancy.createCustomerTenant).toHaveBeenCalledWith(
      { productTenantId: 'p1', customerTenantId: null, resourceScope: null },
      { id: 'acme', parentCustomerTenantId: null },
    );
    expect(audit.append).toHaveBeenCalledWith(
      { productTenantId: 'p1', customerTenantId: null, resourceScope: null },
      expect.objectContaining({ action: 'customer_tenant.created', targetId: 'acme', actorId: 'user-1', metadata: {} }),
    );
  });
});
