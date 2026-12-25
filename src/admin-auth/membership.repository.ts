import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DATABASE, type Database } from '../database/index.js';
import { externalIdentities, organizationMemberships as memberships } from './admin.schema.js';

export interface ExternalIdentity {
  readonly issuer: string;
  readonly subject: string;
  // Unix milliseconds of a provider-verified second factor. Never forward an unverified claim.
  readonly mfaVerifiedAt?: number;
}

@Injectable()
export class MembershipRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async linkedAccount(identity: ExternalIdentity) {
    return (await this.link(identity))?.id;
  }
  async linked(adminId: string, linkId: string) {
    const rows = await this.db
      .select({ id: externalIdentities.linkId })
      .from(externalIdentities)
      .where(and(eq(externalIdentities.adminId, adminId), eq(externalIdentities.linkId, linkId)));
    return rows.length === 1;
  }
  async link(identity: ExternalIdentity) {
    const [row] = await this.db
      .select({ id: externalIdentities.adminId, linkId: externalIdentities.linkId })
      .from(externalIdentities)
      .where(and(eq(externalIdentities.issuer, identity.issuer), eq(externalIdentities.subject, identity.subject)));
    return row;
  }

  async role(adminId: string, organizationId: string) {
    const [row] = await this.db
      .select({ role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.adminId, adminId), eq(memberships.organizationId, organizationId)));
    return row?.role;
  }

  list(adminId: string) {
    return this.db
      .select({ organizationId: memberships.organizationId, role: memberships.role })
      .from(memberships)
      .where(eq(memberships.adminId, adminId))
      .orderBy(memberships.organizationId);
  }
}
