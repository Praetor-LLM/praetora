import { Inject, Injectable } from '@nestjs/common';
import { type AdministrativeScope, type TenantScope, TenancyRepository } from '../tenancy/index.js';
import { adminErrors, AdminHttpError } from './admin-errors.js';
import { AdminRepository } from './admin.repository.js';
import { ADMIN_EXTENSIONS, type AdminExtensions, bounded } from './extensions.js';

interface Actor {
  id: string | null;
  username: string;
  correlationId: string;
}

// Both installation and delegated creation resolve the limit using the
// product's immutable owner. Never dispatch a provider from an untrusted ID.
@Injectable()
export class ResourceAllocation {
  constructor(
    private readonly tenancy: TenancyRepository,
    private readonly admins: AdminRepository,
    @Inject(ADMIN_EXTENSIONS) private readonly extensions: AdminExtensions,
  ) {}

  async customer(scope: TenantScope, input: { id: string; parentCustomerTenantId: string | null }, actor: Actor) {
    const provider = this.extensions.entitlements;
    if (!provider?.customerLimit) return this.tenancy.createCustomerTenant(scope, input);
    const product = await this.tenancy.runtimeProduct(scope.productTenantId);
    if (product?.status !== 'active') throw adminErrors.forbidden();
    const { id, revision } = product.organization;
    return this.allocate(
      'customer',
      id,
      revision,
      scope.productTenantId,
      actor,
      (signal) => provider.customerLimit!(id, signal),
      (maximum) => this.tenancy.tryCreateCustomer(scope, input, { organizationId: id, revision, maximum }),
    );
  }

  async product(authority: AdministrativeScope, id: string, actor: Actor) {
    const provider = this.extensions.entitlements;
    if (!provider?.productLimit) return this.tenancy.tryCreateProduct(authority, id);
    const org = await this.tenancy.organization(authority.kind === 'organization' ? authority.id : 'default');
    if (org?.status !== 'active' || !org.entitled) throw adminErrors.forbidden();
    return this.allocate(
      'product',
      org.id,
      org.policyRevision,
      id,
      actor,
      (signal) => provider.productLimit!(org.id, signal),
      (maximum) => this.tenancy.tryCreateProduct(authority, id, maximum, org.policyRevision),
    );
  }

  private async allocate<T>(
    kind: 'customer' | 'product',
    organizationId: string,
    revision: number,
    targetId: string,
    actor: Actor,
    limit: (signal: AbortSignal) => Promise<number>,
    write: (maximum: number) => Promise<T | null | undefined>,
  ): Promise<T> {
    let aborted = false;
    const audit = (outcome: 'denied' | 'failure' | 'success', reason: string) =>
      this.admins.appendAudit({
        actorAdminId: actor.id,
        actorUsername: actor.username,
        ipAddress: null,
        correlationId: actor.correlationId,
        action: 'organization.' + kind + '_capacity',
        targetType: 'product_tenant',
        targetId,
        outcome,
        metadata: { organization_id: organizationId, policy_revision: revision, reason },
      });
    let maximum: number;
    try {
      maximum = await bounded('capacity', this.extensions.timeoutMs, (signal) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
          },
          { once: true },
        );
        return limit(signal);
      });
      if (!Number.isSafeInteger(maximum) || maximum < 0) throw adminErrors.unavailable();
    } catch (error) {
      await audit('failure', aborted ? 'timeout' : 'unavailable');
      throw error;
    }
    const row = await write(maximum);
    if (row === null) {
      await audit('denied', kind + '_limit');
      throw kind === 'customer'
        ? new AdminHttpError(429, 'customer_limit', 'Product customer limit reached')
        : adminErrors.capacity();
    }
    if (row === undefined) {
      await audit('denied', 'allocation_conflict');
      if (kind === 'product' && (await this.tenancy.organization(organizationId))?.policyRevision === revision)
        throw adminErrors.conflict('product_exists', 'A product tenant with this ID already exists');
      throw adminErrors.conflict('stale_policy', 'Reload organization policy');
    }
    await audit('success', 'allocated');
    return row;
  }
}
