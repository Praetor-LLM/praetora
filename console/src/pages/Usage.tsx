import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { endpoints } from '../api/endpoints';
import { type GroupBy, GROUP_BY, ID_PATTERN, type UsageSummaryRow } from '../api/types';
import { Page } from '../layout/Shell';
import { dateTime, duration, humanize, money, num, pct, relative, short, utcDay } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useSession } from '../session';
import { HBars } from '../ui/charts';
import {
  Callout,
  Card,
  ChipSelect,
  Empty,
  ErrorState,
  Field,
  Kpi,
  Loading,
  Modal,
  NeedsScope,
  Segmented,
  StatusBadge,
  Tabs,
} from '../ui/primitives';

const MAX_DAYS = 366;
type Preset = '7' | '30' | '90' | 'custom';

function toInput(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function Usage() {
  const { can } = useSession();
  const [params] = useSearchParams();
  const [tab, setTab] = useState<'summary' | 'requests'>(params.get('request') ? 'requests' : 'summary');
  if (!can('usage:read')) {
    return (
      <Page title="Usage">
        <Card>
          <NeedsScope scopes={['usage:read']} />
        </Card>
      </Page>
    );
  }
  return (
    <Page
      title="Usage"
      subtitle="The platform's own usage ledger: one logical request per call, with every provider attempt (ADR 0007)."
    >
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'summary', label: 'Summary' },
          { value: 'requests', label: 'Request ledger' },
        ]}
      />
      {tab === 'summary' ? <Summary /> : <Requests initial={params.get('request')} />}
    </Page>
  );
}

function Summary() {
  const { api, context } = useSession();
  const [preset, setPreset] = useState<Preset>('30');
  const [from, setFrom] = useState(toInput(utcDay(-29)));
  const [to, setTo] = useState(toInput(utcDay(0)));
  const [groupBy, setGroupBy] = useState<GroupBy[]>(['model']);
  const [customer, setCustomer] = useState('');
  const productLevel = context.customerTenantId === null && context.resourceScope === null;

  const range =
    preset === 'custom'
      ? { from: new Date(`${from}T00:00:00Z`), to: new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000) }
      : { from: utcDay(1 - Number(preset)), to: utcDay(1) };
  const days = (range.to.getTime() - range.from.getTime()) / 86_400_000;
  const rangeError =
    Number.isNaN(days) || days <= 0
      ? 'The end must be after the start'
      : days > MAX_DAYS
        ? `At most ${MAX_DAYS} days`
        : undefined;
  const customerError =
    customer !== '' && customer !== '*' && !ID_PATTERN.test(customer) ? 'Invalid customer ID' : undefined;

  const summary = useLoad(async () => {
    if (rangeError || customerError) return null;
    return endpoints.usageSummary(api, {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      groupBy,
      ...(customer !== '' && { customerTenantId: customer }),
    });
  }, [api, range.from.getTime(), range.to.getTime(), groupBy.join(','), customer, rangeError, customerError]);

  const rows = summary.data?.rows ?? [];
  const total = rows.reduce(
    (t, r) => ({
      requests: t.requests + r.requests,
      succeeded: t.succeeded + r.succeeded,
      attempts: t.attempts + r.attempts,
      tokens: t.tokens + r.totalTokens,
      noUsage: t.noUsage + r.attemptsWithoutUsage,
    }),
    { requests: 0, succeeded: 0, attempts: 0, tokens: 0, noUsage: 0 },
  );
  const label = (r: UsageSummaryRow) => groupBy.map((g) => r.group[g] ?? '(none)').join(' · ') || 'All requests';

  return (
    <div className="stack">
      <Card>
        <div className="row" style={{ alignItems: 'flex-end', gap: 16 }}>
          <Field label="Period" group>
            <Segmented
              label="Period"
              value={preset}
              onChange={setPreset}
              options={[
                { value: '7', label: '7 days' },
                { value: '30', label: '30 days' },
                { value: '90', label: '90 days' },
                { value: 'custom', label: 'Custom' },
              ]}
            />
          </Field>
          {preset === 'custom' && (
            <>
              <Field label="From (UTC)">
                <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
              </Field>
              <Field label="To (UTC, inclusive)" error={rangeError}>
                <input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
              </Field>
            </>
          )}
          {productLevel && (
            <Field
              label="Customer"
              hint="Empty: product-level requests. * : every customer (needs a grant)."
              error={customerError}
            >
              <input
                className="input"
                style={{ width: 200 }}
                value={customer}
                onChange={(e) => setCustomer(e.target.value.trim())}
                placeholder="acme or *"
              />
            </Field>
          )}
        </div>
        <div style={{ marginTop: 14 }}>
          <Field label="Group by (up to 4)" group>
            <ChipSelect label="Group by" options={GROUP_BY} value={groupBy} onChange={setGroupBy} max={4} />
          </Field>
        </div>
      </Card>

      <ErrorState error={summary.error} onRetry={summary.reload} />
      <div className="grid g-4">
        <Kpi
          label="Requests"
          loading={summary.loading}
          value={num(total.requests)}
          foot={`${pct(total.succeeded, total.requests)} succeeded`}
        />
        <Kpi
          label="Provider attempts"
          loading={summary.loading}
          value={num(total.attempts)}
          foot={`${(total.attempts / Math.max(1, total.requests)).toFixed(2)} per request`}
        />
        <Kpi label="Tokens" loading={summary.loading} value={short(total.tokens)} foot="Reported input + output" />
        <Kpi
          label="Requests without usage"
          loading={summary.loading}
          value={num(summary.data?.requestsWithoutUsage)}
          foot={`${num(total.noUsage)} attempts excluded from token totals`}
        />
      </div>

      {summary.loading ? (
        <Card>
          <Loading rows={5} />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <Empty icon="chart" title="No requests in this period" />
        </Card>
      ) : (
        <div className="grid g-1-2">
          <Card title="Top groups by tokens">
            <HBars
              label="Tokens by group"
              format={short}
              rows={[...rows]
                .sort((a, b) => b.totalTokens - a.totalTokens)
                .slice(0, 8)
                .map((r) => ({ key: label(r), value: r.totalTokens }))}
            />
          </Card>
          <Card flush title="Breakdown">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    {groupBy.map((g) => (
                      <th key={g}>{g}</th>
                    ))}
                    <th className="num">Requests</th>
                    <th className="num">Failed</th>
                    <th className="num">Attempts</th>
                    <th className="num">Input</th>
                    <th className="num">Output</th>
                    <th className="num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      {groupBy.map((g) => (
                        <td key={g} className="mono small">
                          {r.group[g] ?? '—'}
                        </td>
                      ))}
                      <td className="num">{num(r.requests)}</td>
                      <td className="num">{num(r.failed)}</td>
                      <td className="num">
                        {num(r.attempts)}
                        {r.attemptsWithoutUsage > 0 && (
                          <span className="muted small"> ({r.attemptsWithoutUsage} no usage)</span>
                        )}
                      </td>
                      <td className="num">{num(r.inputTokens)}</td>
                      <td className="num">{num(r.outputTokens)}</td>
                      <td className="num strong">{num(r.totalTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}
      {total.noUsage > 0 && (
        <Callout>
          Token totals exclude attempts whose usage the provider did not report. The platform never estimates missing
          counts.
        </Callout>
      )}
    </div>
  );
}

const PAGE = 50;

function Requests({ initial }: { initial: string | null }) {
  const { api } = useSession();
  const [before, setBefore] = useState<string[]>([]);
  const cursor = before[before.length - 1];
  const list = useLoad(
    async () => (await endpoints.usageRequests(api, { limit: PAGE, ...(cursor ? { before: cursor } : {}) })).requests,
    [api, cursor],
  );
  const [open, setOpen] = useState<string | null>(initial);
  return (
    <Card flush>
      <ErrorState error={list.error} onRetry={list.reload} />
      {list.loading ? (
        <div style={{ padding: 18 }}>
          <Loading rows={6} />
        </div>
      ) : (list.data ?? []).length === 0 ? (
        <Empty icon="chart" title="No requests" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Started</th>
                <th>Capability</th>
                <th>Model</th>
                <th>Status</th>
                <th>Customer</th>
                <th>Actor</th>
                <th className="num">Attempts</th>
                <th className="num">Tokens</th>
                <th className="num">Latency</th>
              </tr>
            </thead>
            <tbody>
              {list.data!.map((r) => (
                <tr key={r.id} className="clickable" onClick={() => setOpen(r.id)}>
                  <td className="nowrap">{relative(r.startedAt)}</td>
                  <td>
                    {r.capability.id}
                    {r.prompt && <span className="muted small"> · {r.prompt.name}</span>}
                    {r.personalData && (
                      <span className="muted small" title="Marked as containing personal data">
                        {' '}
                        · personal
                      </span>
                    )}
                    {r.redaction && (
                      <span className="muted small" title="PII redacted before the gateway">
                        {' '}
                        · redacted
                      </span>
                    )}
                  </td>
                  <td className="mono small">{r.model ?? '—'}</td>
                  <td>
                    <StatusBadge status={r.errorCode ? `ai_${r.errorCode}` : r.status} />
                  </td>
                  <td>{r.customerTenantId ?? '—'}</td>
                  <td>{r.actorId ?? '—'}</td>
                  <td className="num">{r.attemptCount}</td>
                  <td className="num">{num(r.usage.totalTokens)}</td>
                  <td className="num">{duration(r.latencyMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row between" style={{ padding: 14 }}>
        <button
          type="button"
          className="btn sm"
          disabled={before.length === 0}
          onClick={() => setBefore((b) => b.slice(0, -1))}
        >
          Newer
        </button>
        <button
          type="button"
          className="btn sm"
          disabled={(list.data ?? []).length < PAGE}
          onClick={() => setBefore((b) => [...b, list.data![list.data!.length - 1]!.startedAt])}
        >
          Older
        </button>
      </div>
      {open && <RequestDetail id={open} onClose={() => setOpen(null)} />}
    </Card>
  );
}

function RequestDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const { api } = useSession();
  const r = useLoad(async () => endpoints.usageRequest(api, id), [api, id]);
  return (
    <Modal wide title="Request" onClose={onClose}>
      <ErrorState error={r.error} />
      {r.loading ? (
        <Loading rows={6} />
      ) : (
        r.data && (
          <div className="stack">
            <dl className="kv">
              <dt>Request ID</dt>
              <dd className="mono">{r.data.id}</dd>
              <dt>Correlation ID</dt>
              <dd className="mono">{r.data.correlationId}</dd>
              <dt>Status</dt>
              <dd>
                <StatusBadge status={r.data.status} />{' '}
                {r.data.errorCode && <span className="mono">{r.data.errorCode}</span>}
              </dd>
              <dt>Capability</dt>
              <dd>
                {r.data.capability.id} v{r.data.capability.version}
                {r.data.prompt && ` · prompt ${r.data.prompt.name} v${r.data.prompt.version ?? '?'}`}
              </dd>
              <dt>Model</dt>
              <dd className="mono">{r.data.model ?? '—'}</dd>
              <dt>Credential mode · payer</dt>
              <dd>
                {humanize(r.data.credentialMode)} · {humanize(r.data.payer)}
              </dd>
              <dt>Scope</dt>
              <dd>
                {r.data.customerTenantId ?? 'product'}
                {r.data.resourceScope && ` › ${r.data.resourceScope.type}:${r.data.resourceScope.id}`}
              </dd>
              <dt>Actor</dt>
              <dd>{r.data.actorId ?? '—'}</dd>
              <dt>Usage</dt>
              <dd>
                {num(r.data.usage.inputTokens)} in · {num(r.data.usage.outputTokens)} out ·{' '}
                {humanize(r.data.usage.source)}
                {r.data.usage.reasoningTokens !== undefined && <> · {num(r.data.usage.reasoningTokens)} reasoning</>}
              </dd>
              {r.data.units && (
                <>
                  <dt>Web usage</dt>
                  <dd>
                    {Object.entries(r.data.units)
                      .map(([unit, n]) => `${humanize(unit)} × ${num(n)}`)
                      .join(' · ')}
                  </dd>
                </>
              )}
              <dt>Personal data</dt>
              <dd>{r.data.personalData ? 'Marked as containing personal data' : 'No'}</dd>
              <dt>PII redaction</dt>
              <dd>
                {r.data.redaction === null
                  ? 'Not redacted'
                  : Object.entries(r.data.redaction.entities)
                      .map(([type, n]) => `${type} × ${n}`)
                      .join(' · ') || 'Applied; nothing found'}
              </dd>
              <dt>Cost</dt>
              <dd>{money(r.data.cost)}</dd>
              <dt>Billing period</dt>
              <dd>{r.data.billingPeriod}</dd>
              <dt>Started · completed</dt>
              <dd>
                {dateTime(r.data.startedAt)} · {dateTime(r.data.completedAt)}
              </dd>
            </dl>
            <div className="strong">Provider attempts</div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Model</th>
                    <th>Outcome</th>
                    <th className="num">Duration</th>
                    <th className="num">Tokens</th>
                    <th>Provider request</th>
                  </tr>
                </thead>
                <tbody>
                  {r.data.attempts.map((a) => (
                    <tr key={a.attemptNumber}>
                      <td>{a.attemptNumber}</td>
                      <td className="mono small">{a.model}</td>
                      <td>
                        <StatusBadge status={a.outcome} />
                      </td>
                      <td className="num">{duration(a.durationMs)}</td>
                      <td className="num">{num(a.usage.totalTokens)}</td>
                      <td className="mono small">{a.providerRequestId ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      )}
    </Modal>
  );
}
