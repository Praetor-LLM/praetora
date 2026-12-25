import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, lte, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DATABASE, type Database } from '../database/index.js';
import { TenancyRepository } from '../tenancy/index.js';
import { AdminRepository } from './admin.repository.js';
import { adminErrors, AdminHttpError } from './admin-errors.js';
import { type AdminPrincipal } from './admin-auth.service.js';
import { invitations as invites, organizationMemberships as members, platformAdmins as users } from './admin.schema.js';
import { ADMIN_EXTENSIONS, type AdminExtensions, bounded } from './extensions.js';
import { MembershipRepository } from './membership.repository.js';

export const assignment = z.strictObject({
  action: z.literal('membership'),
  adminId: z.uuid(),
  role: z.enum(['owner', 'admin', 'viewer']).nullable(),
});
export const teamCommand = z.discriminatedUnion('action', [
  assignment,
  z.strictObject({
    action: z.literal('invite'),
    adminId: z.uuid(),
    role: z.enum(['admin', 'viewer']),
    ttlSeconds: z.number().int().positive().max(2592000).default(604800),
  }),
  z.strictObject({ action: z.literal('cancel'), id: z.uuid() }),
]);
type Change = z.output<typeof teamCommand> | { action: 'accept'; id: string; adminId: string };
type Actor = Pick<AdminPrincipal, 'admin' | 'authority'>;

@Injectable()
export class TeamService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(ADMIN_EXTENSIONS) private readonly extensions: AdminExtensions,
  ) {}
  async list(org: string) {
    const rows = await this.db
      .select({ adminId: members.adminId, username: users.username, role: members.role })
      .from(members)
      .innerJoin(users, eq(users.id, members.adminId))
      .where(eq(members.organizationId, org))
      .orderBy(users.username);
    return {
      members: rows,
      invitations: await this.db
        .select()
        .from(invites)
        .where(and(eq(invites.organizationId, org), gt(invites.expiresAt, sql`clock_timestamp()`))),
    };
  }
  async pending(adminId: string) {
    return {
      invitations: await this.db
        .select()
        .from(invites)
        .where(and(eq(invites.adminId, adminId), gt(invites.expiresAt, sql`clock_timestamp()`))),
    };
  }
  async accept(actor: Actor, id: string) {
    const [row] = await this.db
      .select()
      .from(invites)
      .where(and(eq(invites.adminId, actor.admin.id), eq(invites.id, id)));
    if (!row) throw adminErrors.notFound();
    return this.change(row.organizationId, { action: 'accept', adminId: actor.admin.id, id }, actor);
  }
  // Ask the host before locking: inference admission locks the same organization row, so a
  // slow provider must not be awaited inside the transaction. The revision ties the answer
  // to the policy it was given for.
  private async memberCapacity(org: string, input: Change) {
    const provider = this.extensions.entitlements;
    if (!provider?.memberLimit || input.action === 'cancel') return undefined;
    if (input.action === 'membership' && input.role === null) return undefined;
    if (await new MembershipRepository(this.db).role(input.adminId, org)) return undefined;
    const state = await new TenancyRepository(this.db).organization(org);
    if (state?.status !== 'active' || !state.entitled) return undefined;
    const revision = state.policyRevision;
    try {
      const limit = await bounded('capacity', this.extensions.timeoutMs, (s) => provider.memberLimit!(org, s));
      if (!Number.isSafeInteger(limit) || limit < 0) throw adminErrors.unavailable();
      return { revision, limit };
    } catch (error) {
      // Raised after the caller's authority has been checked, so it is audited like any refusal.
      return { revision, error };
    }
  }
  // Every allocation path uses the same row lock, including operator and embedded writes.
  async change(org: string, input: Change, actor?: Actor) {
    const actorId = actor?.admin.id ?? null;
    const correlationId = randomUUID();
    let revision = 0;
    const audit = (
      db: Database,
      outcome: 'success' | 'denied' | 'failure',
      reason: string,
      target: string,
      role: string,
    ) =>
      new AdminRepository(db).appendAudit({
        actorAdminId: actorId,
        actorUsername: actor?.admin.username ?? 'host',
        correlationId,
        ipAddress: null,
        action: 'organization.' + input.action,
        targetType: input.action === 'cancel' ? 'invitation' : 'platform_admin',
        targetId: target,
        outcome,
        metadata: { organization_id: org, policy_revision: revision, reason, role },
      });
    const capacity = await this.memberCapacity(org, input);
    try {
      return await this.db.transaction(async (tx) => {
        const state = await new TenancyRepository(tx).lockOrganization(org);
        if (!state) throw adminErrors.notFound();
        revision = state.policyRevision;
        const scoped = actor?.authority.kind === 'organization';
        const accepting = input.action === 'accept';
        const removing = input.action === 'membership' && input.role === null;
        if ((state.status !== 'active' || !state.entitled) && (scoped || !removing)) throw adminErrors.forbidden();
        const manager = scoped ? await new MembershipRepository(tx).role(actor.admin.id, org) : undefined;
        if (scoped && (actor.authority.id !== org || !manager || manager === 'viewer')) throw adminErrors.forbidden();
        const within = eq(invites.organizationId, org);
        await tx.delete(invites).where(and(within, lte(invites.expiresAt, sql`clock_timestamp()`)));
        if (input.action === 'cancel') {
          const deleted = await tx
            .delete(invites)
            .where(and(within, eq(invites.id, input.id)))
            .returning();
          if (!deleted.length) throw adminErrors.notFound();
          await audit(tx, 'success', 'cancelled', input.id, 'none');
          return { ok: true };
        }
        const adminId = input.adminId;
        const target = and(eq(members.organizationId, org), eq(members.adminId, adminId));
        const [user] = await tx.select().from(users).where(eq(users.id, adminId)).for('update');
        if (!user || (!removing && (user.status !== 'active' || user.role !== 'member' || user.permissions.length)))
          throw adminErrors.notFound();
        const before = await new MembershipRepository(tx).role(adminId, org);
        const reserved = and(within, eq(invites.adminId, adminId));
        const [pending] = await tx.select().from(invites).where(reserved);
        if (accepting && (!pending || pending.id !== input.id || actorId !== adminId)) throw adminErrors.notFound();
        const role = accepting ? pending!.role : input.role;
        if (scoped && manager !== 'owner' && (role === 'owner' || before === 'owner')) throw adminErrors.forbidden();
        if (before === 'owner' && role !== 'owner') {
          const other = await tx
            .select({ id: members.adminId })
            .from(members)
            .innerJoin(users, eq(users.id, members.adminId))
            .where(
              and(
                eq(members.organizationId, org),
                eq(members.role, 'owner'),
                ne(members.adminId, adminId),
                eq(users.status, 'active'),
              ),
            )
            .limit(1);
          if (!other.length) throw adminErrors.conflict('last_owner', 'Assign another owner first');
        }
        if ((input.action === 'invite' && (before || pending)) || (accepting && before))
          throw adminErrors.conflict('already_reserved', 'Already a member or invited');
        if (!before && role !== null) {
          if (this.extensions.entitlements?.memberLimit) {
            if (capacity?.revision !== revision)
              throw adminErrors.conflict('stale_policy', 'Reload organization policy');
            if (!('limit' in capacity)) throw capacity.error;
            const { limit } = capacity;
            const seats = await tx.$count(members, eq(members.organizationId, org));
            const held = await tx.$count(invites, and(within, gt(invites.expiresAt, sql`clock_timestamp()`)));
            if (seats + held + (pending ? 0 : 1) > limit)
              throw new AdminHttpError(429, 'member_limit', 'Organization member limit reached');
          }
        }
        if (input.action === 'invite') {
          const id = randomUUID();
          await tx.insert(invites).values({
            id,
            adminId,
            role: input.role,
            organizationId: org,
            expiresAt: sql`clock_timestamp()+${input.ttlSeconds}::int * interval '1 second'`,
          });
          await audit(tx, 'success', 'reserved', adminId, input.role);
          return { ok: true, id };
        }
        if (pending) {
          const consumed = await tx
            .delete(invites)
            .where(and(reserved, gt(invites.expiresAt, sql`clock_timestamp()`)))
            .returning();
          if (!consumed.length) throw adminErrors.conflict('expired', 'Invitation expired');
        }
        if (role === null) await tx.delete(members).where(target);
        else {
          const values = { role, grantedBy: actorId, updatedAt: new Date() };
          await tx
            .insert(members)
            .values({ ...values, adminId, organizationId: org })
            .onConflictDoUpdate({ target: [members.adminId, members.organizationId], set: values });
        }
        await audit(tx, 'success', before ? 'changed' : 'allocated', adminId, role ?? 'none');
        return { ok: true };
      });
    } catch (error) {
      if (error instanceof AdminHttpError && revision) {
        const reason = (error.getResponse() as { code: string }).code;
        await audit(
          this.db,
          error.getStatus() === 503 ? 'failure' : 'denied',
          reason,
          'adminId' in input ? input.adminId : input.id,
          'none',
        );
      }
      throw error;
    }
  }
}
