import { Injectable } from '@nestjs/common';
import { type AdminPrincipal, AdminRepository, type ClientInfo } from '../admin-auth/index.js';
import { AuditEventRepository } from '../audit/index.js';
import { type TenantScope } from '../tenancy/index.js';

// Records an administrator's change twice: in the platform administrator trail and in the
// affected product's own audit trail (as the operator CLI does), so product admins see who
// changed their tenant.
@Injectable()
export class AdminAuditor {
  constructor(
    private readonly admins: AdminRepository,
    private readonly tenantAudit: AuditEventRepository,
  ) {}

  async record(
    actor: AdminPrincipal,
    client: ClientInfo,
    event: {
      action: string;
      targetType: string;
      targetId: string | null;
      scope: TenantScope | null;
      metadata?: Record<string, string | number | boolean>;
    },
  ): Promise<void> {
    await this.admins.appendAudit({
      actorAdminId: actor.admin.id,
      actorUsername: actor.admin.username,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      outcome: 'success',
      ipAddress: client.ip,
      correlationId: client.correlationId,
      metadata: {
        ...(actor.authority.kind === 'organization' && { organization_id: actor.authority.id }),
        ...(event.scope !== null && { product: event.scope.productTenantId }),
        ...event.metadata,
      },
    });
    if (event.scope !== null) {
      await this.tenantAudit.append(event.scope, {
        action: event.action,
        targetType: event.targetType,
        targetId: event.targetId,
        outcome: 'success',
        actorId: `admin:${actor.admin.username}`,
        apiKeyId: null,
        correlationId: client.correlationId,
        ...(event.metadata !== undefined && { metadata: event.metadata }),
      });
    }
  }
}
