import { sql } from 'drizzle-orm';
import { reportProducts, type OrganizationAuthority } from '../tenancy/index.js';

export function productHistory(authority: OrganizationAuthority) {
  return sql`select 'product:' || id as event_id, occurred_at, actor_id as actor, action,
      target_type, target_id, outcome, product_tenant_id as product_id, customer_tenant_id as customer_id,
      null::text as reason, null::text as policy_revision
    from audit_events where product_tenant_id in (${reportProducts(authority)})`;
}
