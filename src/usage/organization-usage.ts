import { sql } from 'drizzle-orm';
import { reportProducts, type OrganizationAuthority } from '../tenancy/index.js';

// One immutable row per logical request. Attribute all attempts to the final
// route, as in the product summary. Sum tokens before aggregating requests so
// a retry cannot multiply the recorded charge. Never project credential IDs,
// free-form metadata, actor IDs or request content into a usage export.
export function organizationUsage(authority: OrganizationAuthority) {
  return sql`select r.id, r.product_tenant_id as product_id, r.customer_tenant_id as customer_id,
      r.started_at, r.completed_at, r.status, r.provider, r.model_id, r.capability, r.unit_counts,
      r.payer, r.credential_mode, r.cost_micros, r.cost_currency as currency, r.cost_source,
      a.attempts, a.input_tokens, a.output_tokens, a.without_usage,
      a.attempts <> r.attempt_count as incomplete
    from ai_requests r
    cross join lateral (
      select count(*) as attempts, sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens,
        count(*) filter(where usage_source='unavailable') as without_usage
      from ai_attempts where request_id=r.id and product_tenant_id=r.product_tenant_id
        and customer_tenant_id is not distinct from r.customer_tenant_id
    ) a
    where r.product_tenant_id in (${reportProducts(authority)})
      and r.status in ('succeeded', 'failed')`;
}
