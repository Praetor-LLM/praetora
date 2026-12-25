import { Link } from 'react-router';
import { endpoints } from '../api/endpoints';
import { PLATFORM_ACTIONS, type UsageSummaryRow } from '../api/types';
import { Page } from '../layout/Shell';
import { PROVIDER_NAMES } from './Credentials';
import { humanize, num, pct, relative, short, utcDay } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useProductPath, useSession } from '../session';
import { AreaChart, DensityBars, DotColumns, DotLine, Gauge, PillBars, StripeBars } from '../ui/charts';
import { Icon } from '../ui/Icon';
import { Card, Empty, ErrorState, Kpi, Loading, NeedsScope, StatusBadge } from '../ui/primitives';

const DAYS = 14;

interface Day {
  readonly date: Date;
  readonly row: UsageSummaryRow | undefined;
}

function sum(days: readonly Day[], f: (r: UsageSummaryRow) => number): number {
  return days.reduce((s, d) => s + (d.row ? f(d.row) : 0), 0);
}

function delta(current: number, previous: number): string {
  if (previous === 0) return current === 0 ? '0%' : 'new';
  const d = ((current - previous) / previous) * 100;
  return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
}

export function Overview() {
  const { api, context, role, can } = useSession();
  const path = useProductPath();
  const canUsage = can('usage:read');

  // One summary per UTC day, so the trend uses the ledger's own numbers.
  const daily = useLoad(async () => {
    if (!canUsage) return [];
    return Promise.all(
      Array.from({ length: DAYS }, async (_, i) => {
        const from = utcDay(i - DAYS + 1);
        const to = utcDay(i - DAYS + 2);
        const s = await endpoints.usageSummary(api, { from: from.toISOString(), to: to.toISOString() });
        return { date: from, row: s.rows[0] } satisfies Day;
      }),
    );
  }, [api, canUsage]);
  const credentials = useLoad(
    async () => (can('credentials:read') ? (await endpoints.credentials(api)).credentials : null),
    [api],
  );
  const quotas = useLoad(async () => (canUsage ? (await endpoints.quotas(api)).quotas : null), [api, canUsage]);
  const requests = useLoad(
    async () => (canUsage ? (await endpoints.usageRequests(api, { limit: 5 })).requests : null),
    [api, canUsage],
  );
  const jobs = useLoad(async () => (can('jobs:read') ? (await endpoints.jobs(api, { limit: 4 })).jobs : null), [api]);
  const audit = useLoad(
    async () => (can('audit:read') ? (await endpoints.auditEvents(api, { limit: 4 })).events : null),
    [api],
  );

  const days = daily.data ?? [];
  const last7 = days.slice(-7);
  const prev7 = days.slice(-14, -7);
  const reqs = days.map((d) => d.row?.requests ?? 0);
  const tokens = days.map((d) => d.row?.totalTokens ?? 0);
  const totalReq = sum(last7, (r) => r.requests);
  const totalOk = sum(last7, (r) => r.succeeded);
  const totalTokens = sum(last7, (r) => r.totalTokens);
  const prevReq = sum(prev7, (r) => r.requests);
  const prevTokens = sum(prev7, (r) => r.totalTokens);
  const loading = daily.loading;
  const dayLabel = (d: Date) => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' });
  const weekday = (d: Date) => d.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });

  const creds = credentials.data ?? [];
  const activeCreds = creds.filter((c) => c.status === 'active').length;
  const dayQuota = quotas.data?.find(
    (q) => q.window === 'day' && q.level === (context.customerTenantId ? 'customer' : 'product'),
  );
  const quotaRatio =
    dayQuota && dayQuota.maxRequests
      ? dayQuota.requests / dayQuota.maxRequests
      : dayQuota && dayQuota.maxTokens
        ? dayQuota.tokens / dayQuota.maxTokens
        : 0;

  return (
    <Page
      title="Overview"
      subtitle={
        <>
          AI usage, health and configuration for <strong>{context.productTenantId}</strong>
          {context.customerTenantId && (
            <>
              {' '}
              › <strong>{context.customerTenantId}</strong>
            </>
          )}
          {' · '}
          {role.label} · {context.environment}
        </>
      }
    >
      <div className="stack">
        {canUsage ? (
          <div className="grid g-4">
            <Kpi
              label="Requests · 7 days"
              loading={loading}
              value={num(totalReq)}
              chart={<DotLine values={reqs.slice(-10)} label="Requests per day" />}
              foot={
                <>
                  <b>{delta(totalReq, prevReq)}</b> vs previous 7 days
                </>
              }
            />
            <Kpi
              label="Success rate · 7 days"
              loading={loading}
              value={pct(totalOk, totalReq)}
              chart={<DotColumns values={last7.map((d) => d.row?.failed ?? 0)} label="Failed requests per day" />}
              foot={
                <>
                  <b>{num(totalReq - totalOk)}</b> failed requests
                </>
              }
            />
            <Kpi
              label="Tokens · 7 days"
              loading={loading}
              value={short(totalTokens)}
              chart={<StripeBars values={tokens} label="Tokens per day" />}
              foot={
                <>
                  <b>{delta(totalTokens, prevTokens)}</b> vs previous 7 days
                </>
              }
            />
            <Kpi
              label="Active credentials"
              loading={credentials.loading}
              value={credentials.data === null ? '—' : `${activeCreds} / ${creds.length}`}
              chart={<Gauge value={activeCreds} max={Math.max(1, creds.length)} label="Active credentials" />}
              foot={credentials.data === null ? 'Needs credentials:read' : <>at this tenant level</>}
            />
          </div>
        ) : (
          <Card>
            <NeedsScope scopes={['usage:read']} />
          </Card>
        )}

        {canUsage && (
          <div className="grid g-2-1">
            <Card
              className="hero"
              title={<span className="big-title">Requests per day</span>}
              actions={<span className="text-2">Last {DAYS} days · UTC</span>}
            >
              {loading ? (
                <Loading rows={5} />
              ) : (
                <AreaChart
                  values={reqs}
                  labels={days.map((d) => dayLabel(d.date))}
                  label="Logical requests per day"
                  format={(v) => num(v)}
                />
              )}
              <ErrorState error={daily.error} onRetry={daily.reload} />
            </Card>
            <Card
              title="Daily quota"
              hint={dayQuota ? `${dayQuota.level} level · resets ${relative(dayQuota.windowEnd)}` : undefined}
            >
              {quotas.loading ? (
                <Loading />
              ) : dayQuota ? (
                <>
                  <div className="kpi-value">{pct(quotaRatio, 1, 0)}</div>
                  <DensityBars ratio={quotaRatio} label="Daily quota used" />
                  <div className="row between small text-2" style={{ marginTop: 10 }}>
                    <span>
                      Requests {num(dayQuota.requests)} / {num(dayQuota.maxRequests)}
                    </span>
                    <span>
                      Tokens {short(dayQuota.tokens)} / {short(dayQuota.maxTokens)}
                    </span>
                  </div>
                </>
              ) : (
                <Empty icon="gauge" title="No daily quota">
                  <Link to={path('quotas')}>Set one</Link> to cap requests or tokens per day.
                </Empty>
              )}
            </Card>
          </div>
        )}

        <div className="grid g-3">
          <Card title="Tokens this week" hint="Last 7 days, by day">
            {canUsage ? (
              loading ? (
                <Loading />
              ) : (
                <PillBars
                  values={last7.map((d) => d.row?.totalTokens ?? 0)}
                  labels={last7.map((d) => weekday(d.date))}
                  label="Tokens per day this week"
                />
              )
            ) : (
              <NeedsScope scopes={['usage:read']} />
            )}
          </Card>
          <Card
            title="Recent requests"
            actions={
              canUsage && (
                <Link className="btn sm ghost" to={path('usage')}>
                  Ledger <Icon name="chevronRight" size={14} />
                </Link>
              )
            }
          >
            {requests.data === null ? (
              <NeedsScope scopes={['usage:read']} />
            ) : requests.loading ? (
              <Loading />
            ) : (requests.data ?? []).length === 0 ? (
              <Empty icon="sparkles" title="No requests yet" />
            ) : (
              <div className="list">
                {requests.data!.slice(0, 4).map((r) => (
                  <Link key={r.id} className="list-item" to={path(`usage?request=${r.id}`)}>
                    <span className="li-icon">
                      <Icon name={r.capability.id === 'text.embed' ? 'database' : 'sparkles'} size={16} />
                    </span>
                    <span className="li-text">
                      <span className="li-title">{r.model ?? r.capability.id}</span>
                      <span className="li-sub">
                        {r.capability.id} · {relative(r.startedAt)}
                      </span>
                    </span>
                    <StatusBadge status={r.errorCode ?? r.status} />
                  </Link>
                ))}
              </div>
            )}
          </Card>
          <Card
            title="Provider credentials"
            actions={
              can('credentials:read') && (
                <Link className="btn sm ghost" to={path('credentials')}>
                  Manage <Icon name="chevronRight" size={14} />
                </Link>
              )
            }
          >
            {credentials.data === null ? (
              <NeedsScope scopes={['credentials:read']} />
            ) : credentials.loading ? (
              <Loading />
            ) : creds.length === 0 ? (
              <Empty icon="key" title="No credentials at this level" />
            ) : (
              <div className="list">
                {creds.slice(0, 4).map((c) => (
                  <Link key={c.id} className="list-item" to={path('credentials')}>
                    <span className="li-icon">
                      <Icon name="key" size={16} />
                    </span>
                    <span className="li-text">
                      <span className="li-title">{PROVIDER_NAMES[c.provider] ?? c.provider}</span>
                      <span className="li-sub mono">•••• {c.keyHint ?? '----'}</span>
                    </span>
                    <StatusBadge status={c.status} />
                  </Link>
                ))}
              </div>
            )}
          </Card>
        </div>

        <div className="grid g-3">
          <Card title="Recent jobs">
            {jobs.data === null ? (
              <NeedsScope scopes={['jobs:read']} />
            ) : jobs.loading ? (
              <Loading />
            ) : (jobs.data ?? []).length === 0 ? (
              <Empty icon="layers" title="No jobs" />
            ) : (
              <div className="list">
                {jobs.data!.map((j) => (
                  <Link key={j.id} className="list-item" to={path('jobs')}>
                    <span className="li-icon">
                      <Icon name="layers" size={16} />
                    </span>
                    <span className="li-text">
                      <span className="li-title">{j.type}</span>
                      <span className="li-sub">{relative(j.createdAt)}</span>
                    </span>
                    <StatusBadge status={j.status} />
                  </Link>
                ))}
              </div>
            )}
          </Card>
          <Card title="Audit trail">
            {audit.data === null ? (
              <NeedsScope scopes={['audit:read']} />
            ) : audit.loading ? (
              <Loading />
            ) : (audit.data ?? []).length === 0 ? (
              <Empty icon="shield" title="No audit events" />
            ) : (
              <div className="list">
                {audit.data!.map((e) => (
                  <Link key={e.id} className="list-item" to={path('audit')}>
                    <span className="li-icon">
                      <Icon name="shield" size={16} />
                    </span>
                    <span className="li-text">
                      <span className="li-title">{humanize(e.action.replace('.', ' '))}</span>
                      <span className="li-sub">
                        {e.actorId ?? 'no actor'} · {relative(e.occurredAt)}
                      </span>
                    </span>
                    <Icon name="chevronRight" size={14} />
                  </Link>
                ))}
              </div>
            )}
          </Card>
          <Card title="Quick actions">
            <div className="list">
              {can('ai:invoke') && (
                <Link className="list-item" to={path('playground')}>
                  <span className="li-icon">
                    <Icon name="sparkles" size={16} />
                  </span>
                  <span className="li-text">
                    <span className="li-title">Try a capability</span>
                    <span className="li-sub">Invoke text.generate or text.embed</span>
                  </span>
                  <Icon name="chevronRight" size={14} />
                </Link>
              )}
              {can('documents:write') && (
                <Link className="list-item" to={path('knowledge')}>
                  <span className="li-icon">
                    <Icon name="upload" size={16} />
                  </span>
                  <span className="li-text">
                    <span className="li-title">Ingest a document</span>
                    <span className="li-sub">Add it to this tenant's knowledge base</span>
                  </span>
                  <Icon name="chevronRight" size={14} />
                </Link>
              )}
              {can('credentials:manage') && (
                <Link className="list-item" to={path('credentials')}>
                  <span className="li-icon">
                    <Icon name="key" size={16} />
                  </span>
                  <span className="li-text">
                    <span className="li-title">Add a provider key</span>
                    <span className="li-sub">Bring your own OpenAI, Anthropic, Google or Mistral key</span>
                  </span>
                  <Icon name="chevronRight" size={14} />
                </Link>
              )}
              <Link className="list-item" to={path('access')}>
                <span className="li-icon">
                  <Icon name="user" size={16} />
                </span>
                <span className="li-text">
                  <span className="li-title">What can I do here?</span>
                  <span className="li-sub">
                    {context.scopes.length} of {PLATFORM_ACTIONS.length} scopes granted
                  </span>
                </span>
                <Icon name="chevronRight" size={14} />
              </Link>
            </div>
          </Card>
        </div>
      </div>
    </Page>
  );
}
