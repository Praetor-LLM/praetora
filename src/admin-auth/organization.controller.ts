import { TeamService, assignment } from './team.service.js';
import { ADMIN_EXTENSIONS, type AdminExtensions } from './extensions.js';
import { policySchema } from './organization-host.js';
import { Body, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { DATABASE, type Database } from '../database/index.js';
import { ID_PATTERN, TenancyRepository } from '../tenancy/index.js';
import { AdminController, AdminCtx, Client, RequireAdmin, RequireStepUp } from './admin-auth.guard.js';
import { type AdminPrincipal, type ClientInfo } from './admin-auth.service.js';
import { adminErrors } from './admin-errors.js';
import { AdminRepository } from './admin.repository.js';
import { externalIdentities, organizationMemberships as memberships, platformAdmins } from './admin.schema.js';

const organizationId = z.string().regex(ID_PATTERN);
const adminId = z.uuid();
const identifier = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\s]+$/);
const command = z.discriminatedUnion('action', [
  policySchema.extend({ action: z.literal('policy'), organizationId }),
  z.strictObject({ action: z.literal('create'), organizationId }),
  z.strictObject({ action: z.literal('status'), organizationId, status: z.enum(['active', 'suspended']) }),
  assignment.extend({ organizationId }),
  z.strictObject({ action: z.literal('link'), adminId, issuer: identifier, subject: identifier }),
  z.strictObject({ action: z.literal('unlink'), adminId, linkId: z.uuid() }),
]);

// Installation only. Keep identity bindings opaque in responses and audit events.
@AdminController('organizations')
export class OrganizationController {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly tenancy: TenancyRepository,
    private readonly team: TeamService,
    @Inject(ADMIN_EXTENSIONS) private readonly extensions: AdminExtensions,
  ) {}
  @Get()
  @RequireAdmin('admins:manage', 'tenants:manage')
  async list() {
    return {
      organizations: await this.tenancy.organizations(),
      memberships: await this.db.select().from(memberships),
      links: await this.db
        .select({ adminId: externalIdentities.adminId, linkId: externalIdentities.linkId })
        .from(externalIdentities),
    };
  }

  @Post()
  @HttpCode(200)
  @RequireAdmin('admins:manage', 'tenants:manage')
  @RequireStepUp()
  async change(
    @AdminCtx() actor: AdminPrincipal,
    @Client() client: ClientInfo,
    @Body(new ZodValidationPipe(command)) input: z.output<typeof command>,
  ) {
    if (actor.authority.kind !== 'installation') throw adminErrors.forbidden();
    if (input.action === 'create' && this.extensions.provisioning === 'host-managed') throw adminErrors.forbidden();
    if (input.action === 'membership') return this.team.change(input.organizationId, input, actor);
    return this.db.transaction(async (tx) => {
      const repo = new TenancyRepository(tx);
      const admins = new AdminRepository(tx);
      const metadata: Record<string, string> = {};
      let linkId: string | undefined;
      if ('organizationId' in input) {
        metadata.organization_id = input.organizationId;
        if (input.action === 'create') {
          if (!(await repo.createOrganization(input.organizationId, actor.admin.id)))
            throw adminErrors.conflict('organization_exists', 'Organization already exists');
        } else {
          const org = await repo.lockOrganization(input.organizationId);
          if (!org) throw adminErrors.notFound();
          if (input.action === 'policy') {
            if (org.policyRevision !== input.expectedRevision)
              throw adminErrors.conflict('stale_policy', 'Reload organization policy');
            const { entitled, platformFunding, allowedModels, dailyRequests } = input;
            metadata.previous_revision = String(org.policyRevision);
            metadata.entitled = String(entitled);
            metadata.platform_funding = String(platformFunding);
            metadata.daily_requests = String(dailyRequests);
            metadata.model_count = String(allowedModels?.length ?? 'all');
            await repo.changePolicy(org.id, {
              entitled,
              platformFunding,
              allowedModels,
              dailyRequests,
              retrieval: input.retrieval ?? org.retrieval,
              monthlyBudgetUsd: input.monthlyBudgetUsd === undefined ? org.monthlyBudgetUsd : input.monthlyBudgetUsd,
            });
          }
          if (input.action === 'status') {
            metadata.previous = org.status;
            metadata.status = input.status;
            await repo.changeOrganizationStatus(input.organizationId, input.status);
          }
        }
      }
      if ('adminId' in input) {
        const [account] = await tx
          .select()
          .from(platformAdmins)
          .where(eq(platformAdmins.id, input.adminId))
          .for('update');
        if (!account) throw adminErrors.notFound();
        if (
          input.action !== 'unlink' &&
          (account.status !== 'active' || account.role !== 'member' || account.permissions.length)
        )
          throw adminErrors.forbidden();
        if (input.action === 'link') {
          const [row] = await tx
            .insert(externalIdentities)
            .values({ issuer: input.issuer, subject: input.subject, adminId: input.adminId, linkedBy: actor.admin.id })
            .onConflictDoNothing()
            .returning({ id: externalIdentities.linkId });
          if (!row) throw adminErrors.conflict('identity_exists', 'Identity already linked');
          linkId = row.id;
        } else {
          const rows = await tx
            .delete(externalIdentities)
            .where(and(eq(externalIdentities.linkId, input.linkId), eq(externalIdentities.adminId, input.adminId)))
            .returning({ id: externalIdentities.linkId });
          if (!rows.length) throw adminErrors.notFound();
          linkId = input.linkId;
          await admins.revokeAllSessions(input.adminId);
        }
      }
      if (linkId) metadata.link_id = linkId;
      await admins.appendAudit({
        actorAdminId: actor.admin.id,
        actorUsername: actor.admin.username,
        action: 'organization.' + input.action,
        targetType: 'adminId' in input ? 'platform_admin' : 'organization',
        targetId: 'adminId' in input ? input.adminId : input.organizationId,
        outcome: 'success',
        ipAddress: client.ip,
        correlationId: client.correlationId,
        metadata,
      });
      return { ok: true, linkId };
    });
  }
}
