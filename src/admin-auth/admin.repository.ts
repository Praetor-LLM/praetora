import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm';
import { DATABASE, type Database } from '../database/index.js';
import { type AdminPermission, type AdminRole } from './admin-permissions.js';
import {
  adminAuditEvents,
  adminProductAccess,
  adminRecoveryCodes,
  adminSessions,
  platformAdmins,
} from './admin.schema.js';

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AdminStatus = 'active' | 'disabled';
export type SessionStage = 'password_change' | 'mfa_enrollment' | 'mfa' | 'active';

export interface StoredAdmin {
  readonly revision: number;
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly passwordHash: string | null;
  readonly role: AdminRole;
  readonly permissions: readonly AdminPermission[];
  readonly status: AdminStatus;
  readonly mustChangePassword: boolean;
  readonly totpSecret: string | null;
  readonly totpPendingSecret: string | null;
  readonly totpEnabledAt: Date | null;
  readonly totpLastStep: number | null;
  readonly failedAttempts: number;
  readonly lockedUntil: Date | null;
  readonly lastLoginAt: Date | null;
  readonly passwordChangedAt: Date;
  readonly createdBy: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface StoredSession {
  readonly revision: number;
  readonly method: 'local' | 'external';
  readonly linkId: string | null;
  readonly id: string;
  readonly adminId: string;
  readonly stage: SessionStage;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
  readonly expiresAt: Date;
  readonly mfaVerifiedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export interface ProductAccess {
  readonly productTenantId: string;
  readonly scopes: readonly string[];
  readonly allowedCustomerTenantIds: readonly string[] | null;
  readonly updatedAt: Date;
}

function toAccess(row: typeof adminProductAccess.$inferSelect): ProductAccess {
  return {
    productTenantId: row.productTenantId,
    scopes: row.scopes,
    allowedCustomerTenantIds: row.allowedCustomerTenantIds,
    updatedAt: row.updatedAt,
  };
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function toAdmin(row: typeof platformAdmins.$inferSelect): StoredAdmin {
  return {
    ...row,
    role: row.role as AdminRole,
    permissions: row.permissions as AdminPermission[],
    status: row.status as AdminStatus,
  };
}

function toSession(row: typeof adminSessions.$inferSelect): StoredSession {
  return {
    id: row.id,
    adminId: row.adminId,
    stage: row.stage as SessionStage,
    revision: row.revision,
    method: row.method,
    linkId: row.linkId,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    mfaVerifiedAt: row.mfaVerifiedAt,
    revokedAt: row.revokedAt,
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
  };
}

// Persistence for platform administrators, their sessions and recovery codes. Platform data,
// not tenant data: every method is reachable only from the admin module and the operator CLI.
@Injectable()
export class AdminRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  // ---- administrators ---------------------------------------------------------------------

  async count(): Promise<number> {
    const [row] = await this.db.select({ n: sql<number>`count(*)::int` }).from(platformAdmins);
    return row?.n ?? 0;
  }

  async create(input: {
    username: string;
    displayName: string;
    passwordHash: string;
    role: AdminRole;
    permissions: readonly AdminPermission[];
    createdBy: string | null;
  }): Promise<StoredAdmin> {
    const [row] = await this.db
      .insert(platformAdmins)
      .values({ ...input, permissions: [...input.permissions], mustChangePassword: true })
      .returning();
    return toAdmin(row!);
  }

  async findByUsername(username: string): Promise<StoredAdmin | undefined> {
    if (!USERNAME_PATTERN.test(username)) return undefined;
    const [row] = await this.db.select().from(platformAdmins).where(eq(platformAdmins.username, username));
    return row && toAdmin(row);
  }

  async get(id: string): Promise<StoredAdmin | undefined> {
    if (!UUID.test(id)) return undefined;
    const [row] = await this.db.select().from(platformAdmins).where(eq(platformAdmins.id, id));
    return row && toAdmin(row);
  }

  async list(): Promise<StoredAdmin[]> {
    return (await this.db.select().from(platformAdmins).orderBy(asc(platformAdmins.username))).map(toAdmin);
  }

  // Active administrators holding a permission, excluding one account (for "last owner" checks).
  async countActiveWith(permission: AdminPermission, excludeId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(platformAdmins)
      .where(
        and(
          eq(platformAdmins.status, 'active'),
          ne(platformAdmins.id, excludeId),
          sql`${permission} = any(${platformAdmins.permissions})`,
        ),
      );
    return row?.n ?? 0;
  }

  async update(
    id: string,
    patch: Partial<{
      displayName: string;
      role: AdminRole;
      permissions: readonly AdminPermission[];
      status: AdminStatus;
      passwordHash: string;
      mustChangePassword: boolean;
      passwordChangedAt: Date;
      totpSecret: string | null;
      totpPendingSecret: string | null;
      totpEnabledAt: Date | null;
      totpLastStep: number | null;
      lastLoginAt: Date;
    }>,
  ): Promise<StoredAdmin | undefined> {
    const { permissions, ...rest } = patch;
    const values = {
      ...rest,
      ...(permissions !== undefined && { permissions: [...permissions] }),
      updatedAt: new Date(),
    };
    const [row] = await this.db.update(platformAdmins).set(values).where(eq(platformAdmins.id, id)).returning();
    return row && toAdmin(row);
  }

  // Accepts a TOTP step only if it is newer than the last accepted one (atomic, so two
  // concurrent requests cannot both use the same code).
  async acceptTotpStep(id: string, step: number): Promise<boolean> {
    const rows = await this.db
      .update(platformAdmins)
      .set({ totpLastStep: step })
      .where(
        and(
          eq(platformAdmins.id, id),
          sql`(${platformAdmins.totpLastStep} is null or ${platformAdmins.totpLastStep} < ${step})`,
        ),
      )
      .returning({ id: platformAdmins.id });
    return rows.length > 0;
  }

  // Counts a failed sign-in step and locks the account once the threshold is reached. The lock
  // doubles for each further run of failures, capped at 24 hours.
  async recordFailure(id: string, threshold: number, lockMs: number): Promise<Date | null> {
    const [row] = await this.db
      .update(platformAdmins)
      .set({ failedAttempts: sql`${platformAdmins.failedAttempts} + 1` })
      .where(eq(platformAdmins.id, id))
      .returning({ failed: platformAdmins.failedAttempts });
    const failed = row?.failed ?? 0;
    if (failed < threshold || failed % threshold !== 0) return null;
    const runs = failed / threshold;
    const until = new Date(Date.now() + Math.min(lockMs * 2 ** (runs - 1), 86_400_000));
    await this.db.update(platformAdmins).set({ lockedUntil: until }).where(eq(platformAdmins.id, id));
    return until;
  }

  async clearFailures(id: string): Promise<void> {
    await this.db.update(platformAdmins).set({ failedAttempts: 0, lockedUntil: null }).where(eq(platformAdmins.id, id));
  }

  // ---- product console access (ADR 0021) -----------------------------------------------------

  async listProductAccess(adminId: string): Promise<ProductAccess[]> {
    const rows = await this.db
      .select()
      .from(adminProductAccess)
      .where(eq(adminProductAccess.adminId, adminId))
      .orderBy(asc(adminProductAccess.productTenantId));
    return rows.map(toAccess);
  }

  async getProductAccess(adminId: string, productTenantId: string): Promise<ProductAccess | undefined> {
    const [row] = await this.db
      .select()
      .from(adminProductAccess)
      .where(and(eq(adminProductAccess.adminId, adminId), eq(adminProductAccess.productTenantId, productTenantId)));
    return row && toAccess(row);
  }

  async putProductAccess(input: {
    adminId: string;
    productTenantId: string;
    scopes: readonly string[];
    allowedCustomerTenantIds: readonly string[] | null;
    grantedBy: string;
  }): Promise<ProductAccess> {
    const values = {
      adminId: input.adminId,
      productTenantId: input.productTenantId,
      scopes: [...input.scopes],
      allowedCustomerTenantIds: input.allowedCustomerTenantIds && [...input.allowedCustomerTenantIds],
      grantedBy: input.grantedBy,
    };
    const [row] = await this.db
      .insert(adminProductAccess)
      .values(values)
      .onConflictDoUpdate({
        target: [adminProductAccess.adminId, adminProductAccess.productTenantId],
        set: {
          scopes: values.scopes,
          allowedCustomerTenantIds: values.allowedCustomerTenantIds,
          grantedBy: values.grantedBy,
          updatedAt: new Date(),
        },
      })
      .returning();
    return toAccess(row!);
  }

  async deleteProductAccess(adminId: string, productTenantId: string): Promise<boolean> {
    const rows = await this.db
      .delete(adminProductAccess)
      .where(and(eq(adminProductAccess.adminId, adminId), eq(adminProductAccess.productTenantId, productTenantId)))
      .returning({ id: adminProductAccess.adminId });
    return rows.length > 0;
  }

  // ---- recovery codes -----------------------------------------------------------------------

  // Callers pass keyed hashes (AdminAuthService), never the codes.
  async replaceRecoveryCodes(adminId: string, codeHashes: readonly string[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.delete(adminRecoveryCodes).where(eq(adminRecoveryCodes.adminId, adminId));
      if (codeHashes.length > 0) {
        await tx.insert(adminRecoveryCodes).values(codeHashes.map((codeHash) => ({ adminId, codeHash })));
      }
    });
  }

  // Marks a code used; true only for the first use of an unused code.
  async consumeRecoveryCode(adminId: string, codeHash: string): Promise<boolean> {
    const rows = await this.db
      .update(adminRecoveryCodes)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(adminRecoveryCodes.adminId, adminId),
          eq(adminRecoveryCodes.codeHash, codeHash),
          isNull(adminRecoveryCodes.usedAt),
        ),
      )
      .returning({ id: adminRecoveryCodes.id });
    return rows.length > 0;
  }

  async remainingRecoveryCodes(adminId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(adminRecoveryCodes)
      .where(and(eq(adminRecoveryCodes.adminId, adminId), isNull(adminRecoveryCodes.usedAt)));
    return row?.n ?? 0;
  }

  // ---- sessions -----------------------------------------------------------------------------

  async createSession(input: {
    revision: number;
    method: 'local' | 'external';
    linkId: string | null;
    tokenHash: string;
    adminId: string;
    stage: SessionStage;
    createdAt: Date;
    expiresAt: Date;
    mfaVerifiedAt: Date | null;
    ipAddress: string | null;
    userAgent: string | null;
  }): Promise<StoredSession> {
    const [row] = await this.db
      .insert(adminSessions)
      .values({ ...input, lastSeenAt: input.createdAt })
      .returning();
    return toSession(row!);
  }

  async findSession(tokenHash: string): Promise<StoredSession | undefined> {
    const [row] = await this.db.select().from(adminSessions).where(eq(adminSessions.tokenHash, tokenHash));
    return row && toSession(row);
  }

  async touchSession(id: string, now: Date): Promise<void> {
    await this.db.update(adminSessions).set({ lastSeenAt: now }).where(eq(adminSessions.id, id));
  }

  async markSessionMfa(id: string, now: Date): Promise<void> {
    await this.db.update(adminSessions).set({ mfaVerifiedAt: now }).where(eq(adminSessions.id, id));
  }

  async revokeSession(id: string, adminId?: string): Promise<boolean> {
    const rows = await this.db
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(adminSessions.id, id),
          isNull(adminSessions.revokedAt),
          ...(adminId === undefined ? [] : [eq(adminSessions.adminId, adminId)]),
        ),
      )
      .returning({ id: adminSessions.id });
    return rows.length > 0;
  }

  async revokeAllSessions(adminId: string, exceptId?: string): Promise<number> {
    const rows = await this.db
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(adminSessions.adminId, adminId),
          isNull(adminSessions.revokedAt),
          ...(exceptId === undefined ? [] : [ne(adminSessions.id, exceptId)]),
        ),
      )
      .returning({ id: adminSessions.id });
    return rows.length;
  }

  async activeSessions(adminId: string, now: Date): Promise<StoredSession[]> {
    const rows = await this.db
      .select()
      .from(adminSessions)
      .where(and(eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt), gt(adminSessions.expiresAt, now)))
      .orderBy(desc(adminSessions.lastSeenAt));
    return rows.map(toSession);
  }

  // Housekeeping: drops sessions that ended more than a day ago.
  async purgeEndedSessions(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - 86_400_000);
    const rows = await this.db
      .delete(adminSessions)
      .where(
        sql`${adminSessions.expiresAt} < ${cutoff.toISOString()} or ${adminSessions.revokedAt} < ${cutoff.toISOString()}`,
      )
      .returning({ id: adminSessions.id });
    return rows.length;
  }

  // ---- audit --------------------------------------------------------------------------------

  async appendAudit(event: {
    actorAdminId: string | null;
    actorUsername: string | null;
    action: string;
    targetType: string;
    targetId: string | null;
    outcome: 'success' | 'failure' | 'denied';
    ipAddress: string | null;
    correlationId: string;
    metadata?: Record<string, string | number | boolean>;
  }): Promise<void> {
    const metadata = event.metadata ?? {};
    for (const [k, v] of Object.entries(metadata)) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(k) || (typeof v === 'string' && v.length > 200)) {
        throw new Error('Unsafe admin audit metadata');
      }
    }
    await this.db.insert(adminAuditEvents).values({ ...event, metadata });
  }

  async listAudit(options: {
    limit?: number;
    before?: Date;
    actorAdminId?: string;
  }): Promise<(typeof adminAuditEvents.$inferSelect)[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const where = [
      ...(options.before === undefined ? [] : [lt(adminAuditEvents.occurredAt, options.before)]),
      ...(options.actorAdminId === undefined ? [] : [eq(adminAuditEvents.actorAdminId, options.actorAdminId)]),
    ];
    return this.db
      .select()
      .from(adminAuditEvents)
      .where(where.length === 0 ? undefined : and(...where))
      .orderBy(desc(adminAuditEvents.occurredAt))
      .limit(limit);
  }
}
