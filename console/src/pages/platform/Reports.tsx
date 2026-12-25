import { useState } from 'react';
import { useSignedInAdmin } from '../../admin-session';
import { Page } from '../../layout/Shell';
import { dateTime, num } from '../../lib/format';
import { useLoad } from '../../lib/useLoad';
import { Card, Empty, ErrorState, Field, Kpi, Loading, StatusBadge } from '../../ui/primitives';

interface Totals {
  group: string | null;
  productId: string | null;
  requests: number;
  failures: number;
  attempts: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number | null;
  currency: string | null;
  estimated: number;
  unpriced: number;
  incompleteRequests: number;
}
interface Report {
  from: string;
  to: string;
  timeZone: string;
  groupBy: string;
  totals: Totals[];
  previous: Totals[];
  groups: Totals[];
  nextCursor: string | null;
  lastUpdatedAt: string | null;
  monthlyBudgetUsd: number | null;
  remainingUsd: number | null;
  forecastUsd: number | null;
  forecastAssumption: string;
}
interface AuditEvent {
  eventId: string;
  occurredAt: string;
  actor: string | null;
  action: string;
  outcome: string;
  reason: string | null;
  targetType: string;
  targetId: string | null;
  productId: string | null;
}

function amount(value: number | null, currency = 'USD') {
  return value === null
    ? '—'
    : new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 6 }).format(value);
}

function Summary({ rows, label }: { rows: Totals[]; label: string }) {
  if (!rows.length) return <Empty title="No activity in this period" />;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            {[
              label,
              'Requests',
              'Failures',
              'Attempts',
              'Input tokens',
              'Output tokens',
              'Cost',
              'Estimated',
              'Unpriced',
              'Incomplete',
            ].map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={JSON.stringify([r.group, r.productId, r.currency])}>
              <td>
                {r.productId && r.group !== r.productId && r.productId + ' / '}
                {r.group ?? (r.productId ? 'All customers' : (r.currency ?? 'Unknown'))}
              </td>
              <td>{num(r.requests)}</td>
              <td>{num(r.failures)}</td>
              <td>{num(r.attempts)}</td>
              <td>{num(r.inputTokens)}</td>
              <td>{num(r.outputTokens)}</td>
              <td>{r.currency && r.costMicros !== null ? amount(r.costMicros / 1e6, r.currency) : 'Unpriced'}</td>
              <td>{num(r.estimated)}</td>
              <td>{num(r.unpriced)}</td>
              <td>{num(r.incompleteRequests)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Reports() {
  const { client } = useSignedInAdmin();
  const [query, setQuery] = useState('timeZone=UTC&groupBy=product');
  return (
    <Page title="Reports" subtitle={client.organizationId + ' · Usage, costs and audit history'}>
      <div className="stack">
        <Card title="Report period" hint="Inclusive dates. Leave dates blank for the current month to date.">
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const filters = new URLSearchParams();
              new FormData(e.currentTarget).forEach((value, key) => {
                if (typeof value === 'string' && value.trim()) filters.set(key, value.trim());
              });
              setQuery(filters.toString());
            }}
          >
            <div className="form-grid">
              <Field label="From">
                <input className="input" type="date" name="from" />
              </Field>
              <Field label="To">
                <input className="input" type="date" name="to" />
              </Field>
              <Field label="Time zone" hint="IANA name, such as Europe/London">
                <input className="input" name="timeZone" defaultValue="UTC" required />
              </Field>
              <Field label="Group by">
                <select className="select" name="groupBy">
                  {['product', 'customer', 'model', 'provider', 'payer', 'credential'].map((d) => (
                    <option key={d} value={d}>
                      {d === 'credential' ? 'Credential source' : d}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Product ID">
                <input className="input" name="productId" />
              </Field>
              <Field label="Customer ID" hint="Requires a product ID">
                <input className="input" name="customerId" />
              </Field>
            </div>
            <div>
              <button className="btn primary" type="submit">
                Apply filters
              </button>
            </div>
          </form>
        </Card>
        <Results key={query} query={query} />
      </div>
    </Page>
  );
}

function Results({ query }: { query: string }) {
  const { client } = useSignedInAdmin();
  const [groups, setGroups] = useState('');
  const [history, setHistory] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<unknown>();
  const overview = useLoad(
    () => client.request<Report>('GET', '/reports/overview?' + query + groups),
    [client, query, groups],
  );
  const audit = useLoad(
    () =>
      client.request<{ events: AuditEvent[]; nextCursor: string | null }>('GET', '/reports/audit?' + query + history),
    [client, query, history],
  );
  const r = overview.data;
  async function download() {
    setDownloading(true);
    setError(undefined);
    try {
      const events: unknown[] = [];
      let cursor: string | null = null;
      do {
        const page: { events: unknown[]; nextCursor: string | null; organizationId: string; version: number } =
          await client.request(
            'GET',
            '/reports/export?' + query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
          );
        if (page.organizationId !== client.organizationId || page.version !== 1)
          throw new Error('Unexpected usage export');
        events.push(...page.events);
        cursor = page.nextCursor;
        if (!cursor) {
          const link = document.createElement('a');
          link.href = URL.createObjectURL(
            new Blob([JSON.stringify({ ...page, events })], { type: 'application/json' }),
          );
          link.download = 'usage-' + page.organizationId + '.json';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        }
      } while (cursor);
    } catch (err: unknown) {
      setError(err);
    } finally {
      setDownloading(false);
    }
  }
  return (
    <>
      <ErrorState error={overview.error ?? error} onRetry={overview.reload} />
      {overview.loading ? (
        <Loading />
      ) : (
        r && (
          <>
            <Card
              title="Usage and costs"
              hint={r.from + ' – ' + r.to + ' · ' + r.timeZone + ' · Last recorded ' + dateTime(r.lastUpdatedAt)}
              actions={
                <button className="btn" type="button" disabled={downloading} onClick={() => void download()}>
                  Export usage
                </button>
              }
            >
              <Summary rows={r.totals} label="Currency" />
              <h4>Previous period</h4>
              <Summary rows={r.previous} label="Currency" />
            </Card>
            <div className="grid g-3">
              <Kpi label="Monthly budget" value={amount(r.monthlyBudgetUsd)} />
              <Kpi label="Remaining" value={amount(r.remainingUsd)} />
              <Kpi label="Month-end forecast" value={amount(r.forecastUsd)} foot={r.forecastAssumption} />
            </div>
            <Card title={'By ' + r.groupBy} hint="Requests include retries once. Attempts count each provider call.">
              <Summary rows={r.groups} label={r.groupBy} />
              <Pagination cursor={groups} next={r.nextCursor} change={setGroups} />
            </Card>
          </>
        )
      )}
      <Card title="Audit history">
        <ErrorState error={audit.error} onRetry={audit.reload} />
        {audit.loading ? (
          <Loading />
        ) : (
          audit.data && (
            <>
              {!audit.data.events.length && <Empty title="No audit events in this period" />}
              {audit.data.events.map((e) => (
                <div key={e.eventId} className="list-item">
                  <span className="grow">
                    <strong>{e.action}</strong> · {e.actor ?? 'System'}
                    <div className="small muted">
                      {dateTime(e.occurredAt)} · {e.productId ?? client.organizationId} · {e.targetType} {e.targetId}{' '}
                      {e.reason}
                    </div>
                  </span>
                  <StatusBadge status={e.outcome} />
                </div>
              ))}
              <Pagination cursor={history} next={audit.data.nextCursor} change={setHistory} />
            </>
          )
        )}
      </Card>
    </>
  );
}

function Pagination({ cursor, next, change }: { cursor: string; next: string | null; change: (c: string) => void }) {
  return (
    <div className="row">
      {cursor && (
        <button className="btn sm" type="button" onClick={() => change('')}>
          First page
        </button>
      )}
      {next && (
        <button className="btn sm" type="button" onClick={() => change('&cursor=' + encodeURIComponent(next))}>
          Next page
        </button>
      )}
    </div>
  );
}
