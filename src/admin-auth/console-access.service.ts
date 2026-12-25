import { Injectable } from '@nestjs/common';
import { type FastifyRequest } from 'fastify';
import { type ConsoleAccess, type ConsoleDelegation } from '../common/auth/console-delegation.js';
import { INSTALLATION_SCOPE, ID_PATTERN, PLATFORM_ACTIONS, TenancyRepository } from '../tenancy/index.js';
import { readCookie, sessionCookieName } from './admin-cookies.js';
import { AdminAuthService } from './admin-auth.service.js';
import { adminErrors } from './admin-errors.js';
import { AdminRepository, type StoredAdmin } from './admin.repository.js';
import { MembershipRepository } from './membership.repository.js';

const ALL_SCOPES: readonly string[] = PLATFORM_ACTIONS;
const READ_SCOPES: readonly string[] = PLATFORM_ACTIONS.filter((a) => a.endsWith(':read'));
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface ProductConsoleAccess {
  readonly scopes: readonly string[];
  readonly allowedCustomerTenantIds: readonly string[] | null;
  // "role": from consoles:read / consoles:manage; "grant": from a per-product grant.
  readonly source: 'role' | 'grant';
}

// Product console access for console users (ADR 0021). Sources:
// - role permissions: consoles:manage (every scope, every product) or consoles:read (read scopes);
// - membership in the owning organization (viewer or admin scope within its products),
// - a per-product grant (admin_product_access) with explicit scopes and customer limits.
// Combine only rules that cover the selected customer. Lists use product-level access.
@Injectable()
export class ConsoleAccessService implements ConsoleDelegation {
  constructor(
    private readonly auth: AdminAuthService,
    private readonly memberships: MembershipRepository,
    private readonly admins: AdminRepository,
    private readonly tenancy: TenancyRepository,
  ) {}

  private fromRole(admin: StoredAdmin): ProductConsoleAccess | undefined {
    if (admin.permissions.includes('consoles:manage')) {
      return { scopes: ALL_SCOPES, allowedCustomerTenantIds: null, source: 'role' };
    }
    if (admin.permissions.includes('consoles:read')) {
      return { scopes: READ_SCOPES, allowedCustomerTenantIds: null, source: 'role' };
    }
    return undefined;
  }

  async effective(
    admin: StoredAdmin,
    productTenantId: string,
    customerId: string | null = null,
    selected?: string,
  ): Promise<ProductConsoleAccess | undefined> {
    if (admin.status !== 'active' || !ID_PATTERN.test(productTenantId)) return undefined;
    const owner = await this.tenancy.productOwner(productTenantId);
    if (owner === undefined) return undefined;
    const membership = await this.memberships.role(admin.id, owner);
    if (selected !== undefined && (selected !== owner || !membership)) return undefined;
    const installation = selected === undefined ? this.fromRole(admin) : undefined;
    const role: ProductConsoleAccess | undefined =
      membership === 'admin' || membership === 'owner'
        ? { scopes: ALL_SCOPES, allowedCustomerTenantIds: null, source: 'role' }
        : (installation ??
          (membership === 'viewer'
            ? { scopes: READ_SCOPES, allowedCustomerTenantIds: null, source: 'role' }
            : undefined));
    const row = await this.admins.getProductAccess(admin.id, productTenantId);
    const grant: ProductConsoleAccess | undefined = row && {
      scopes: ALL_SCOPES.filter((s) => row.scopes.includes(s)),
      allowedCustomerTenantIds: row.allowedCustomerTenantIds,
      source: 'grant',
    };
    if (role === undefined) return grant;
    if (grant === undefined) return role;
    if (
      grant.allowedCustomerTenantIds !== null &&
      (customerId === null || !grant.allowedCustomerTenantIds.includes(customerId))
    )
      return role;
    return { ...role, scopes: ALL_SCOPES.filter((s) => role.scopes.includes(s) || grant.scopes.includes(s)) };
  }

  // Products the user can open, with their access in each.
  async products(
    admin: StoredAdmin,
    selected?: string,
  ): Promise<{ productTenantId: string; status: string; access: ProductConsoleAccess }[]> {
    const products = await this.tenancy.consoleProducts(
      selected !== undefined
        ? { kind: 'delegated', organizations: [selected], products: [] }
        : this.fromRole(admin)
          ? INSTALLATION_SCOPE
          : {
              kind: 'delegated',
              organizations: (await this.memberships.list(admin.id)).map((m) => m.organizationId),
              products: (await this.admins.listProductAccess(admin.id)).map((p) => p.productTenantId),
            },
    );
    const out: { productTenantId: string; status: string; access: ProductConsoleAccess }[] = [];
    for (const p of products) {
      const access = await this.effective(admin, p.id, null, selected);
      if (access !== undefined) out.push({ productTenantId: p.id, status: p.status, access });
    }
    return out;
  }

  async authenticate(req: FastifyRequest, productTenantId: string): Promise<ConsoleAccess> {
    if (req.headers['x-praetor-admin'] !== '1') throw adminErrors.unauthenticated();
    const principal = await this.auth.resolve(readCookie(req, sessionCookieName(this.auth.settings)));
    if (principal === undefined) throw adminErrors.unauthenticated();
    if (principal.session.stage !== 'active') throw adminErrors.wrongStage();
    if (!SAFE_METHODS.has(req.method)) {
      const presented = req.headers['x-csrf-token'];
      if (!this.auth.csrfMatches(principal.tokenHash, typeof presented === 'string' ? presented : undefined)) {
        throw adminErrors.csrf();
      }
    }
    const selected = req.headers['x-praetor-organization'];
    if (selected !== undefined && typeof selected !== 'string') throw adminErrors.noProductAccess();
    const customer = req.headers['x-customer-tenant-id'];
    const access = await this.effective(
      principal.admin,
      productTenantId,
      typeof customer === 'string' ? customer : null,
      selected,
    );
    if (access === undefined) throw adminErrors.noProductAccess();
    return {
      canAssignPayer: selected === undefined && principal.admin.permissions.includes('consoles:manage'),
      userId: principal.admin.id,
      username: principal.admin.username,
      productTenantId,
      scopes: access.scopes,
      allowedCustomerTenantIds: access.allowedCustomerTenantIds,
    };
  }

  async currentAccess(
    userId: string,
    productTenantId: string,
    customerId: string | null,
  ): Promise<ConsoleAccess | undefined> {
    const admin = await this.admins.get(userId);
    if (admin === undefined) return undefined;
    const access = await this.effective(admin, productTenantId, customerId);
    return (
      access && {
        userId: admin.id,
        username: admin.username,
        productTenantId,
        scopes: access.scopes,
        allowedCustomerTenantIds: access.allowedCustomerTenantIds,
      }
    );
  }
}
