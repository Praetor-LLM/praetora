import { sql } from 'drizzle-orm';
import { type AdministrativeScope, organizationFilter } from './administrative-scope.js';

export type OrganizationAuthority = Extract<AdministrativeScope, { kind: 'organization' }>;

// Reuse the same server-side ownership relation for reports and downloads. Never
// widen an absent selection to installation scope. Include suspended products
// for historical accounting while the organization itself must be accessible.
export function reportOrganization(authority: OrganizationAuthority) {
  const id = organizationFilter(authority);
  if (id === undefined) throw new Error('Organization selection required');
  return sql`select id, monthly_budget_usd from organizations
    where id = ${id} and status = 'active' and entitled`;
}

export function reportProducts(authority: OrganizationAuthority) {
  return sql`select id from product_tenants where organization_id in
    (select id from (${reportOrganization(authority)}) selected)`;
}
