import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DATABASE, type Database } from '../database/index.js';
import { ID_PATTERN, TenancyRepository } from '../tenancy/index.js';
import { AdminRepository, sha256 } from './admin.repository.js';
import { adminErrors } from './admin-errors.js';
import { externalIdentities, platformAdmins } from './admin.schema.js';
import { ADMIN_EXTENSIONS, type AdminExtensions } from './extensions.js';
import { MembershipRepository } from './membership.repository.js';
import { assignment, TeamService } from './team.service.js';

export const policySchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  entitled: z.boolean(),
  platformFunding: z.boolean(),
  allowedModels: z.array(z.string().min(1).max(200)).max(500).nullable(),
  dailyRequests: z.number().int().min(0).max(1000000000).nullable(),
  retrieval: z.boolean().optional(),
  monthlyBudgetUsd: z.number().int().min(0).max(2147483647).nullable().optional(),
});
const identifier = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\s]+$/);
const identitySchema = z.strictObject({ issuer: identifier, subject: identifier });

// In-process capability for a trusted server. Never bind these methods to browser routes.
@Injectable()
export class OrganizationHost {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(ADMIN_EXTENSIONS) private readonly extensions: AdminExtensions,
    private readonly team: TeamService,
  ) {}
  private hosted() {
    if (this.extensions.provisioning !== 'host-managed') throw adminErrors.forbidden();
  }
  private audit(tx: Database, id: string, action: string, revision: number) {
    return new AdminRepository(tx).appendAudit({
      actorAdminId: null,
      actorUsername: 'host',
      action: 'organization.' + action,
      targetType: 'organization',
      targetId: id,
      ipAddress: null,
      correlationId: randomUUID(),
      metadata: { organization_id: id, policy_revision: revision },
      outcome: 'success',
    });
  }
  async provision(operationId: string) {
    this.hosted();
    const key = sha256(identifier.parse(operationId));
    return this.db.transaction(async (tx) => {
      const row = await new TenancyRepository(tx).provision(key);
      await this.audit(tx, row.id, 'provision', row.policyRevision);
      return { id: row.id, policyRevision: row.policyRevision };
    });
  }
  async lookup(id: string) {
    this.hosted();
    const row = await new TenancyRepository(this.db).organization(z.string().regex(ID_PATTERN).parse(id));
    if (!row) return undefined;
    const { provisioningKey, ...visible } = row;
    return { ...visible, managed: provisioningKey !== null };
  }
  async policy(id: string, input: z.input<typeof policySchema>) {
    return this.update(id, policySchema.parse(input));
  }
  async status(id: string, status: 'active' | 'suspended') {
    return this.update(id, z.enum(['active', 'suspended']).parse(status));
  }
  private async update(id: string, change: 'active' | 'suspended' | z.output<typeof policySchema>) {
    this.hosted();
    return this.db.transaction(async (tx) => {
      const repo = new TenancyRepository(tx);
      const row = await repo.lockOrganization(id);
      if (!row?.provisioningKey) throw adminErrors.notFound();
      if (typeof change === 'string') await repo.changeOrganizationStatus(id, change);
      else {
        if (change.expectedRevision !== row.policyRevision)
          throw adminErrors.conflict('stale_policy', 'Reload organization policy');
        const {
          entitled,
          platformFunding,
          dailyRequests,
          allowedModels,
          retrieval = row.retrieval,
          monthlyBudgetUsd = row.monthlyBudgetUsd,
        } = change;
        await repo.changePolicy(id, {
          entitled,
          platformFunding,
          dailyRequests,
          allowedModels,
          retrieval,
          monthlyBudgetUsd,
        });
      }
      const updated = (await repo.organization(id))!;
      await this.audit(tx, id, typeof change === 'string' ? 'status' : 'policy', updated.policyRevision);
      return { id, status: updated.status, policyRevision: updated.policyRevision, entitled: updated.entitled };
    });
  }
  async membership(orgId: string, adminId: string, role: z.input<typeof assignment>['role']) {
    this.hosted();
    if (!(await this.lookup(orgId))?.managed) throw adminErrors.notFound();
    return this.team.change(orgId, assignment.parse({ action: 'membership', adminId, role }));
  }
  async enroll(input: z.input<typeof identitySchema>) {
    if (!this.extensions.identity || this.extensions.authentication === 'local') throw adminErrors.forbidden();
    const identity = identitySchema.parse(input);
    return this.db.transaction(async (tx) => {
      // Serialize repeated first-login callbacks before allocating an account.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(identity)},0))`);
      const existing = await new MembershipRepository(tx).linkedAccount(identity);
      if (existing) {
        const account = await new AdminRepository(tx).get(existing);
        if (!account || account.status !== 'active' || account.role !== 'member' || account.permissions.length)
          throw adminErrors.forbidden();
        return { id: account.id, username: account.username };
      }
      const username = 'external-' + randomUUID();
      const [user] = await tx
        .insert(platformAdmins)
        .values({ username, displayName: username, role: 'member', permissions: [], mustChangePassword: false })
        .returning({ id: platformAdmins.id, username: platformAdmins.username });
      await tx.insert(externalIdentities).values({ ...identity, adminId: user!.id });
      return user!;
    });
  }
  async revoke(adminId: string) {
    this.hosted();
    await new AdminRepository(this.db).revokeAllSessions(z.uuid().parse(adminId));
  }
  async unlink(input: z.input<typeof identitySchema>) {
    this.hosted();
    const identity = identitySchema.parse(input);
    await this.db.transaction(async (tx) => {
      const link = await new MembershipRepository(tx).link(identity);
      if (!link) return;
      await tx.delete(externalIdentities).where(eq(externalIdentities.linkId, link.linkId));
      await new AdminRepository(tx).revokeAllSessions(link.id);
    });
  }
}
