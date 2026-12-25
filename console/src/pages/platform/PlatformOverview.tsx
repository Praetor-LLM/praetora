import { Link } from 'react-router';
import { useSignedInAdmin } from '../../admin-session';
import { Invitations } from './Organizations';
import { PLATFORM_ACTIONS } from '../../api/types';
import { Page } from '../../layout/Shell';
import { duration, num, pct, short } from '../../lib/format';
import { useLoad } from '../../lib/useLoad';
import { Gauge, HBars } from '../../ui/charts';
import { Icon } from '../../ui/Icon';
import { Callout, Card, Empty, ErrorState, Kpi, Loading, StatusBadge } from '../../ui/primitives';

export function PlatformOverview() {
  const { client, run, can, info } = useSignedInAdmin();
  const overview = useLoad(async () => (can('monitoring:read') ? run(() => client.overview()) : null), [client]);
  const mine = useLoad(async () => (await run(() => client.myProducts())).products, [client]);
  const o = overview.data;

  return (
    <Page
      title="Home"
      subtitle={
        <>
          Signed in as <strong>{info.admin.displayName}</strong>
          {client.organizationId ? (
            <>
              {' '}
              in <strong>{client.organizationId}</strong>
            </>
          ) : (
            ' (' + info.admin.role + ')'
          )}
          . Open a product console to work with its data.
        </>
      }
    >
      <div className="stack">
        {!client.organizationId && info.admin.role === 'member' && <Invitations />}
        {!client.organizationId && info.recoveryCodesRemaining !== null && info.recoveryCodesRemaining <= 3 && (
          <Callout tone="warn">
            You have {info.recoveryCodesRemaining} recovery code{info.recoveryCodesRemaining === 1 ? '' : 's'} left.{' '}
            <Link to="/platform/security">Generate new ones</Link>.
          </Callout>
        )}
        <Card
          title="Your product consoles"
          hint="Your role, organization memberships and product grants determine which consoles you can open."
        >
          <ErrorState error={mine.error} onRetry={mine.reload} />
          {mine.loading && !mine.data ? (
            <Loading />
          ) : (mine.data ?? []).length === 0 ? (
            <Empty icon="building" title="No product consoles yet">
              Ask a user manager to give you access to a product.
            </Empty>
          ) : (
            <div className="grid g-3">
              {mine.data!.map((p) => {
                const full = p.access.scopes.length === PLATFORM_ACTIONS.length;
                const readOnly = p.access.scopes.every((s) => s.endsWith(':read'));
                return (
                  <Link
                    key={p.productTenantId}
                    className="list-item"
                    to={`/p/${encodeURIComponent(p.productTenantId)}`}
                  >
                    <span className="li-icon">
                      <Icon name="building" size={16} />
                    </span>
                    <span className="li-text">
                      <span className="li-title mono">{p.productTenantId}</span>
                      <span className="li-sub">
                        {full ? 'Full access' : readOnly ? 'Read-only' : `${p.access.scopes.length} scopes`}
                        {p.access.allowedCustomerTenantIds &&
                          ` · ${p.access.allowedCustomerTenantIds.length} customer(s)`}
                      </span>
                    </span>
                    {p.status !== 'active' ? <StatusBadge status={p.status} /> : <Icon name="chevronRight" size={14} />}
                  </Link>
                );
              })}
            </div>
          )}
        </Card>
        {o === null ? null : (
          <>
            <ErrorState error={overview.error} onRetry={overview.reload} />
            <div className="grid g-4">
              <Kpi
                label="Products"
                loading={overview.loading}
                value={num(o?.products.total)}
                foot={
                  <>
                    <b>{num(o?.products.suspended)}</b> suspended · <b>{num(o?.products.customers)}</b> customers
                  </>
                }
              />
              <Kpi
                label="Requests · 24 hours"
                loading={overview.loading}
                value={num(o?.usage.last24h.requests)}
                foot={
                  <>
                    <b>{o ? pct(o.usage.last24h.requests - o.usage.last24h.failed, o.usage.last24h.requests) : '—'}</b>{' '}
                    succeeded
                  </>
                }
              />
              <Kpi
                label="Tokens · 7 days"
                loading={overview.loading}
                value={short(o?.usage.last7d.totalTokens)}
                foot={
                  <>
                    <b>{num(o?.usage.last7d.requests)}</b> requests
                  </>
                }
              />
              <Kpi
                label="Job queue"
                loading={overview.loading}
                value={num(o?.jobs.queued)}
                foot={
                  <>
                    <b>{num(o?.jobs.running)}</b> running · oldest waiting {duration(o?.jobs.oldestQueuedAgeMs ?? 0)}
                  </>
                }
              />
            </div>
            <div className="grid g-2-1">
              <Card
                className="hero"
                title={<span className="big-title">Busiest products · 7 days</span>}
                actions={
                  can('tenants:read') && (
                    <Link className="btn sm" to="/platform/products">
                      All products <Icon name="chevronRight" size={14} />
                    </Link>
                  )
                }
              >
                {overview.loading ? (
                  <Loading rows={5} />
                ) : (o?.usage.topProducts7d.length ?? 0) === 0 ? (
                  <Empty icon="chart" title="No requests in the last 7 days" />
                ) : (
                  <HBars
                    label="Requests per product, last 7 days"
                    format={num}
                    rows={o!.usage.topProducts7d.map((p) => ({
                      key: p.productTenantId ?? '(unknown)',
                      value: p.requests,
                    }))}
                  />
                )}
              </Card>
              <Card title="User accounts">
                {o && (
                  <div className="stack" style={{ gap: 10 }}>
                    <Gauge
                      value={o.admins.active - o.admins.withoutMfa}
                      max={Math.max(1, o.admins.active)}
                      label="Active users with two-step verification"
                    />
                    <div className="row between small text-2">
                      <span>{num(o.admins.active)} active</span>
                      <span>{num(o.admins.total - o.admins.active)} disabled</span>
                    </div>
                    {o.admins.withoutMfa > 0 && (
                      <div className="small muted">
                        {o.admins.withoutMfa} active account(s) have not finished setting up their authenticator yet.
                        They cannot use the console until they do.
                      </div>
                    )}
                  </div>
                )}
              </Card>
            </div>
            <div className="grid g-2">
              <Card
                title="Provider credentials by status"
                hint="All products and customers. Keys themselves are never visible."
              >
                {o && Object.keys(o.credentialsByStatus).length === 0 ? (
                  <Empty icon="key" title="No provider credentials yet" />
                ) : (
                  <div className="list">
                    {Object.entries(o?.credentialsByStatus ?? {}).map(([status, count]) => (
                      <div key={status} className="list-item">
                        <span className="li-text">
                          <StatusBadge status={status} />
                        </span>
                        <span className="strong">{num(count)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
              <Card title="Errors · 7 days">
                {o && (
                  <div className="stack" style={{ gap: 6 }}>
                    <div className="kpi-value">{pct(o.usage.last7d.failed, o.usage.last7d.requests)}</div>
                    <div className="small text-2">
                      {num(o.usage.last7d.failed)} failed of {num(o.usage.last7d.requests)} requests across all
                      products. Each failure is listed per product in its usage tab.
                    </div>
                  </div>
                )}
              </Card>
            </div>
          </>
        )}
      </div>
    </Page>
  );
}
