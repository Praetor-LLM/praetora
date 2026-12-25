import { Injectable } from '@nestjs/common';
import { ID_PATTERN, isPlatformAction, TenancyRepository } from '../tenancy/index.js';
import { ConsoleAccessService } from './console-access.service.js';
import { type AdminPermission, type AdminRole, hasAll, permissionsFor } from './admin-permissions.js';
import { type AdminPrincipal, type ClientInfo } from './admin-auth.service.js';
import { adminErrors } from './admin-errors.js';
import { AdminRepository, type StoredAdmin, USERNAME_PATTERN } from './admin.repository.js';
import { hashPassword, temporaryPassword } from './password.js';

export interface AdminView {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly role: AdminRole;
  readonly permissions: readonly AdminPermission[];
  readonly status: string;
  readonly mfaEnabled: boolean;
  readonly mustChangePassword: boolean;
  readonly locked: boolean;
  readonly lastLoginAt: string | null;
  readonly createdAt: string;
}

// Safe view: never the password hash, TOTP seed, failure counters or recovery codes.
export function adminView(a: StoredAdmin, now: Date = new Date()): AdminView {
  return {
    id: a.id,
    username: a.username,
    displayName: a.displayName,
    role: a.role,
    permissions: a.permissions,
    status: a.status,
    mfaEnabled: a.totpSecret !== null,
    mustChangePassword: a.mustChangePassword,
    locked: a.lockedUntil !== null && a.lockedUntil > now,
    lastLoginAt: a.lastLoginAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
  };
}

// Management of platform administrator accounts (ADR 0020). Rules that stop privilege escalation
// and lock-out:
// - nobody manages their own account here (self-service lives under /auth);
// - an actor can only grant permissions they hold, and only manage accounts whose current
//   permissions they hold;
// - at least one active account keeps admins:manage.
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly admins: AdminRepository,
    private readonly consoles: ConsoleAccessService,
    private readonly tenancy: TenancyRepository,
  ) {}

  async list(): Promise<AdminView[]> {
    return (await this.admins.list()).map((a) => adminView(a));
  }

  private resolvePermissions(actor: StoredAdmin, role: AdminRole, custom: readonly AdminPermission[] | undefined) {
    if (role === 'custom' && (custom === undefined || custom.length === 0)) {
      throw adminErrors.validation([{ path: 'permissions', message: 'a custom role needs at least one permission' }]);
    }
    const permissions = permissionsFor(role, custom ?? []);
    if (!hasAll(actor.permissions, permissions)) throw adminErrors.forbidden();
    return permissions;
  }

  private async target(actor: AdminPrincipal, id: string): Promise<StoredAdmin> {
    if (id === actor.admin.id) {
      throw adminErrors.conflict('self_management', 'Use your own security settings to change your account');
    }
    const target = await this.admins.get(id);
    if (target === undefined) throw adminErrors.notFound();
    if (!hasAll(actor.admin.permissions, target.permissions)) throw adminErrors.forbidden();
    return target;
  }

  private async keepAnAdminManager(target: StoredAdmin, losesManage: boolean): Promise<void> {
    if (losesManage && target.permissions.includes('admins:manage')) {
      if ((await this.admins.countActiveWith('admins:manage', target.id)) === 0) {
        throw adminErrors.conflict('last_admin_manager', 'At least one active administrator must keep admins:manage');
      }
    }
  }

  async create(
    actor: AdminPrincipal,
    input: { username: string; displayName: string; role: AdminRole; permissions?: AdminPermission[] | undefined },
    client: ClientInfo,
  ): Promise<{ admin: AdminView; temporaryPassword: string }> {
    const username = input.username.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(username)) {
      throw adminErrors.validation([
        { path: 'username', message: 'must be 3-64 lowercase letters, digits, ".", "_" or "-"' },
      ]);
    }
    const permissions = this.resolvePermissions(actor.admin, input.role, input.permissions);
    if ((await this.admins.findByUsername(username)) !== undefined) {
      throw adminErrors.conflict('admin_exists', 'An administrator with this username already exists');
    }
    const password = temporaryPassword();
    const created = await this.admins.create({
      username,
      displayName: input.displayName.trim(),
      passwordHash: await hashPassword(password),
      role: input.role,
      permissions,
      createdBy: actor.admin.id,
    });
    await this.audit(actor, client, 'admin.created', created, { role: input.role, permissions: permissions.join(',') });
    return { admin: adminView(created), temporaryPassword: password };
  }

  async update(
    actor: AdminPrincipal,
    id: string,
    patch: {
      displayName?: string | undefined;
      role?: AdminRole | undefined;
      permissions?: AdminPermission[] | undefined;
    },
    client: ClientInfo,
  ): Promise<AdminView> {
    const target = await this.target(actor, id);
    let role = target.role;
    let permissions = target.permissions;
    if (patch.role !== undefined || patch.permissions !== undefined) {
      role = patch.role ?? target.role;
      permissions = this.resolvePermissions(actor.admin, role, patch.permissions ?? target.permissions);
      await this.keepAnAdminManager(target, !permissions.includes('admins:manage'));
    }
    const updated = (await this.admins.update(target.id, {
      ...(patch.displayName !== undefined && { displayName: patch.displayName.trim() }),
      role,
      permissions,
    }))!;
    // Permission changes take effect on the next request; nothing is cached per session.
    await this.audit(actor, client, 'admin.updated', updated, { role, permissions: permissions.join(',') });
    return adminView(updated);
  }

  async setStatus(actor: AdminPrincipal, id: string, status: 'active' | 'disabled', client: ClientInfo) {
    const target = await this.target(actor, id);
    if (status === 'disabled') await this.keepAnAdminManager(target, true);
    const updated = (await this.admins.update(target.id, { status }))!;
    if (status === 'disabled') await this.admins.revokeAllSessions(target.id);
    await this.audit(actor, client, status === 'disabled' ? 'admin.disabled' : 'admin.enabled', updated);
    return adminView(updated);
  }

  async resetPassword(actor: AdminPrincipal, id: string, client: ClientInfo) {
    const target = await this.target(actor, id);
    const password = temporaryPassword();
    const updated = (await this.admins.update(target.id, {
      passwordHash: await hashPassword(password),
      mustChangePassword: true,
      passwordChangedAt: new Date(),
    }))!;
    await this.admins.clearFailures(target.id);
    await this.admins.revokeAllSessions(target.id);
    await this.audit(actor, client, 'admin.password_reset', updated);
    return { admin: adminView(updated), temporaryPassword: password };
  }

  async resetMfa(actor: AdminPrincipal, id: string, client: ClientInfo) {
    const target = await this.target(actor, id);
    const updated = (await this.admins.update(target.id, {
      totpSecret: null,
      totpPendingSecret: null,
      totpEnabledAt: null,
      totpLastStep: null,
    }))!;
    await this.admins.replaceRecoveryCodes(target.id, []);
    await this.admins.revokeAllSessions(target.id);
    await this.audit(actor, client, 'admin.mfa_reset', updated);
    return adminView(updated);
  }

  async unlock(actor: AdminPrincipal, id: string, client: ClientInfo) {
    const target = await this.target(actor, id);
    await this.admins.clearFailures(target.id);
    await this.audit(actor, client, 'admin.unlocked', target);
    return adminView((await this.admins.get(target.id))!);
  }

  // ---- product console access (ADR 0021) --------------------------------------------------

  async productAccess(id: string) {
    const target = await this.admins.get(id);
    if (target === undefined) throw adminErrors.notFound();
    const grants = await this.admins.listProductAccess(id);
    return {
      roleAccess: target.permissions.includes('consoles:manage')
        ? ('manage' as const)
        : target.permissions.includes('consoles:read')
          ? ('read' as const)
          : null,
      grants: grants.map((g) => ({
        productTenantId: g.productTenantId,
        scopes: g.scopes,
        allowedCustomerTenantIds: g.allowedCustomerTenantIds,
        updatedAt: g.updatedAt.toISOString(),
      })),
    };
  }

  async grantProductAccess(
    actor: AdminPrincipal,
    id: string,
    productTenantId: string,
    input: { scopes: readonly string[]; allowedCustomerTenantIds: readonly string[] | null },
    client: ClientInfo,
  ) {
    const target = await this.target(actor, id);
    if (!ID_PATTERN.test(productTenantId)) throw adminErrors.notFound();
    const resolved = await this.tenancy.resolveProduct(actor.authority, productTenantId);
    if (!resolved) {
      throw adminErrors.notFound();
    }
    if (input.scopes.length === 0 || !input.scopes.every(isPlatformAction)) {
      throw adminErrors.validation([{ path: 'scopes', message: 'choose at least one product scope' }]);
    }
    for (const customerId of input.allowedCustomerTenantIds ?? []) {
      if ((await this.tenancy.getCustomerTenant(resolved.scope, customerId)) === undefined) {
        throw adminErrors.validation([
          { path: 'allowedCustomerTenantIds', message: 'no such customer in this product' },
        ]);
      }
    }
    // Nobody grants more than they hold in that product.
    const mine = await this.consoles.effective(actor.admin, productTenantId);
    const covered =
      mine !== undefined &&
      input.scopes.every((s) => mine.scopes.includes(s)) &&
      (mine.allowedCustomerTenantIds === null ||
        (input.allowedCustomerTenantIds !== null &&
          input.allowedCustomerTenantIds.every((c) => mine.allowedCustomerTenantIds!.includes(c))));
    if (!covered) throw adminErrors.forbidden();
    await this.admins.putProductAccess({
      adminId: target.id,
      productTenantId,
      scopes: input.scopes,
      allowedCustomerTenantIds: input.allowedCustomerTenantIds,
      grantedBy: actor.admin.id,
    });
    await this.audit(actor, client, 'admin.product_access_granted', target, {
      product: productTenantId,
      scopes: input.scopes.join(','),
      customers: (input.allowedCustomerTenantIds?.join(',') ?? '*').slice(0, 200),
    });
    return this.productAccess(target.id);
  }

  async revokeProductAccess(actor: AdminPrincipal, id: string, productTenantId: string, client: ClientInfo) {
    const target = await this.target(actor, id);
    if (!(await this.admins.deleteProductAccess(target.id, productTenantId))) throw adminErrors.notFound();
    await this.audit(actor, client, 'admin.product_access_revoked', target, { product: productTenantId });
    return this.productAccess(target.id);
  }

  async revokeSessions(actor: AdminPrincipal, id: string, client: ClientInfo): Promise<{ revoked: number }> {
    const target = await this.target(actor, id);
    const revoked = await this.admins.revokeAllSessions(target.id);
    await this.audit(actor, client, 'admin.sessions_revoked', target, { count: revoked });
    return { revoked };
  }

  private audit(
    actor: AdminPrincipal,
    client: ClientInfo,
    action: string,
    target: StoredAdmin,
    metadata: Record<string, string | number | boolean> = {},
  ): Promise<void> {
    return this.admins.appendAudit({
      actorAdminId: actor.admin.id,
      actorUsername: actor.admin.username,
      action,
      targetType: 'platform_admin',
      targetId: target.id,
      outcome: 'success',
      ipAddress: client.ip,
      correlationId: client.correlationId,
      metadata: { target_username: target.username, ...metadata },
    });
  }
}
