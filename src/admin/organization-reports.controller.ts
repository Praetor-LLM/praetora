import { Get, Header, Inject, Query } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  AdminController,
  AdminCtx,
  adminErrors,
  type AdminPrincipal,
  OrganizationRoute,
  organizationHistory,
  RequireAdmin,
} from '../admin-auth/index.js';
import { productHistory } from '../audit/index.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { DATABASE, type Database } from '../database/index.js';
import { ID_PATTERN, reportOrganization } from '../tenancy/index.js';
import { organizationUsage } from '../usage/index.js';

const dimensions = {
  product: sql`product_id`,
  customer: sql`customer_id`,
  model: sql`model_id`,
  provider: sql`provider`,
  payer: sql`payer`,
  credential: sql`credential_mode`,
};
const query = z
  .strictObject({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    timeZone: z
      .string()
      .max(80)
      .regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/)
      .default('UTC'),
    productId: z.string().regex(ID_PATTERN).optional(),
    customerId: z.string().regex(ID_PATTERN).optional(),
    groupBy: z.enum(['product', 'customer', 'provider', 'model', 'payer', 'credential']).default('product'),
    cursor: z
      .string()
      .min(1)
      .max(2048)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  })
  .refine((q) => !q.customerId || q.productId !== undefined, {
    path: ['productId'],
    message: 'A customer needs a product',
  });
type QueryInput = z.output<typeof query>;

function selection(actor: AdminPrincipal) {
  if (actor.authority.kind !== 'organization') throw adminErrors.forbidden();
  return actor.authority;
}

// Use local calendar dates, not 24-hour intervals, on both sides of DST.
function period(q: QueryInput) {
  let today: string;
  try {
    today = new Intl.DateTimeFormat('sv-SE', { timeZone: q.timeZone }).format(new Date());
  } catch {
    throw adminErrors.validation([{ path: 'timeZone', message: 'Expected an IANA time zone' }]);
  }
  const to = q.to ?? today;
  const from = q.from ?? to.slice(0, 7) + '-01';
  const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  if (days < 1 || days > 366 || from.startsWith('0000'))
    throw adminErrors.validation([{ path: 'from', message: 'Expected an inclusive range of 1 to 366 days' }]);
  const first = sql`${from}::date`;
  const next = sql`(${to}::date+1)`;
  const midnight = (d: SQL) => sql`(${d}::timestamp at time zone ${q.timeZone})`;
  return {
    from,
    to,
    timeZone: q.timeZone,
    start: midnight(first),
    end: midnight(next),
    previous: midnight(sql`(${first}-${days}::int)`),
    monthToDate: to === today && from === today.slice(0, 7) + '-01' && !q.productId,
    days,
  };
}

function filters(q: QueryInput) {
  return sql`${q.productId ? sql`and product_id=${q.productId}` : sql``}
    ${q.customerId ? sql`and customer_id=${q.customerId}` : sql``}`;
}

// Keyset pagination keeps sub-millisecond timestamps intact, with an immutable
// event ID as a tiebreaker. A cursor can only restrict the selected rows.
function continuation(q: QueryInput, descending = false) {
  if (!q.cursor) return sql``;
  const key = Buffer.from(q.cursor, 'base64url').toString();
  if (key.includes('\0') || Buffer.from(key).toString('base64url') !== q.cursor)
    throw adminErrors.validation([{ path: 'cursor', message: 'Invalid cursor' }]);
  return sql`where sort_key ${descending ? sql`<` : sql`>`} ${key}`;
}
type Row = { sort_key: string; [key: string]: unknown };
function page(rows: Row[], limit: number) {
  const items = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? Buffer.from(items[limit - 1]!.sort_key).toString('base64url') : null;
  return { events: items.map(({ sort_key: _key, ...event }) => event), nextCursor };
}

const totals = sql`currency, count(*)::int as requests,
  count(*) filter(where status='failed')::int as failures,
  sum(attempts)::float8 as attempts, coalesce(sum(input_tokens),0)::float8 as "inputTokens",
  coalesce(sum(output_tokens),0)::float8 as "outputTokens", sum(without_usage)::float8 as "attemptsWithoutUsage",
  count(*) filter(where incomplete)::int as "incompleteRequests",
  sum(cost_micros)::float8 as "costMicros", count(*) filter(where cost_micros is null)::int as unpriced,
  count(*) filter(where cost_source like '%estimat%')::int as estimated,
  max(completed_at) as "lastUpdatedAt"`;

type Summary = {
  currency: string | null;
  costMicros: number | null;
  lastUpdatedAt: string | null;
  sort_key: string;
  prior: boolean;
  overall: boolean;
};

@OrganizationRoute()
@AdminController('reports')
export class OrganizationReportsController {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  @Get(['overview', 'usage', 'cost', 'breakdown'])
  @Header('Cache-Control', 'no-store')
  @RequireAdmin('monitoring:read')
  async overview(@AdminCtx() actor: AdminPrincipal, @Query(new ZodValidationPipe(query)) q: QueryInput) {
    const scope = selection(actor);
    const p = period(q);
    const bucket = q.groupBy === 'product' || q.groupBy === 'customer' ? sql`product_id` : sql`null::text`;
    // One statement gives the breakdown and both periods the same database
    // snapshot. Keep unpriced requests in their own null-currency row.
    const result = await this.db.execute(sql`
      with filtered as (
        select *, started_at < ${p.start} as prior, ${bucket} as owner_id,
          ${dimensions[q.groupBy]} as dimension
        from (${organizationUsage(scope)}) usage_rows
        where started_at >= ${p.previous} and started_at < ${p.end} ${filters(q)}
      ), summary as (
        select prior, grouping(dimension)=1 as overall, owner_id as "productId", dimension as "group",
          jsonb_build_array(owner_id,dimension,currency)::text collate "C" as sort_key, ${totals}
        from filtered group by grouping sets ((prior,currency),(prior,currency,owner_id,dimension))
      ), breakdown as (
        select * from (select * from summary where not prior and not overall) current_groups
        ${continuation(q)} order by sort_key limit ${q.limit + 1}
      )
      select monthly_budget_usd as budget,
        (select json_agg(summary order by currency) from summary where overall) as aggregates,
        (select json_agg(breakdown order by sort_key) from breakdown) as groups
      from (${reportOrganization(scope)}) settings`);
    const [report] = (
      result as { rows: { budget: number | null; aggregates: Summary[] | null; groups: Row[] | null }[] }
    ).rows;
    if (!report) throw adminErrors.forbidden();
    const summary = (prior: boolean) =>
      (report.aggregates ?? [])
        .filter((r) => r.prior === prior)
        .map(({ sort_key: _key, prior: _prior, overall: _overall, ...row }) => row);
    const current = summary(false);
    const lastUpdatedAt =
      current
        .map((row) => row.lastUpdatedAt)
        .filter((t): t is string => !!t)
        .sort()
        .at(-1) ?? null;
    const { events: groups, nextCursor } = page(report.groups ?? [], q.limit);
    const end = new Date(p.to);
    const monthDays = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
    const spent =
      p.monthToDate && current.length === 1 && current[0]?.currency === 'USD' && current[0].costMicros !== null
        ? current[0].costMicros / 1000000
        : null;
    const forecastUsd = spent === null ? null : (spent * monthDays) / p.days;
    return {
      organizationId: scope.id,
      from: p.from,
      to: p.to,
      timeZone: p.timeZone,
      groupBy: q.groupBy,
      totals: current,
      previous: summary(true),
      groups,
      nextCursor,
      lastUpdatedAt,
      monthlyBudgetUsd: report.budget,
      forecastUsd,
      remainingUsd: spent === null || report.budget === null ? null : report.budget - spent,
      forecastAssumption:
        'Unfiltered month-to-date USD costs divided by elapsed calendar days (including today), multiplied by days in month. No forecast for missing prices or other currencies.',
    };
  }

  @Get('export')
  @Header('Cache-Control', 'no-store')
  @RequireAdmin('monitoring:read')
  async download(@AdminCtx() actor: AdminPrincipal, @Query(new ZodValidationPipe(query)) q: QueryInput) {
    const scope = selection(actor);
    const p = period(q);
    const result = await this.db.execute(sql`
      select * from (
        select id as "eventId", ${scope.id}::text as "organizationId", product_id as "productId",
          customer_id as "customerId", started_at as "timestamp", completed_at as "completedAt",
          capability, provider, model_id as model, status, payer, credential_mode as "credentialMode",
          attempts::int as attempts, input_tokens::float8 as "inputTokens", output_tokens::float8 as "outputTokens",
          unit_counts as "unitCounts", without_usage::int as "attemptsWithoutUsage", incomplete,
          cost_micros::text as "costMicros", currency, cost_source as "costSource",
          '[]'::json as corrections,
          (to_char(started_at at time zone 'UTC','YYYYMMDDHH24MISSUS')||id) collate "C" as sort_key
        from (${organizationUsage(scope)}) usage_rows
        where started_at >= ${p.start} and started_at < ${p.end} ${filters(q)}
      ) events ${continuation(q)} order by sort_key limit ${q.limit + 1}`);
    return {
      version: 1,
      organizationId: scope.id,
      from: p.from,
      to: p.to,
      timeZone: p.timeZone,
      ...page((result as { rows: Row[] }).rows, q.limit),
    };
  }

  @Get('audit')
  @Header('Cache-Control', 'no-store')
  @RequireAdmin('audit:read')
  async audit(@AdminCtx() actor: AdminPrincipal, @Query(new ZodValidationPipe(query)) q: QueryInput) {
    const scope = selection(actor);
    const p = period(q);
    const result = await this.db.execute(sql`
      select * from (
        select event_id as "eventId", occurred_at as "occurredAt", actor, action,
          target_type as "targetType", target_id as "targetId", outcome, reason, policy_revision as "policyRevision",
          product_id as "productId", customer_id as "customerId",
          (to_char(occurred_at at time zone 'UTC','YYYYMMDDHH24MISSUS')||event_id) collate "C" as sort_key
        from (${productHistory(scope)} union all ${organizationHistory(scope)}) history
        where occurred_at >= ${p.start} and occurred_at < ${p.end} ${filters(q)}
      ) events ${continuation(q, true)} order by sort_key desc limit ${q.limit + 1}`);
    return { organizationId: scope.id, ...page((result as { rows: Row[] }).rows, q.limit) };
  }
}
