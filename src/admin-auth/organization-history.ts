import { sql } from 'drizzle-orm';
import { reportOrganization, type OrganizationAuthority } from '../tenancy/index.js';

// AdminAuditor also writes scoped product changes to audit_events. Do not
// include the installation copy or disclose arbitrary metadata or addresses.
export function organizationHistory(authority: OrganizationAuthority) {
  return sql`select 'org:' || id as event_id, occurred_at, actor_username as actor, action,
      target_type, target_id, outcome, null::text as product_id, null::text as customer_id,
      metadata->>'reason' as reason, metadata->>'policy_revision' as policy_revision
    from admin_audit_events
    where metadata->>'organization_id' in (select id from (${reportOrganization(authority)}) selected)
      and not (metadata ? 'product')`;
}
