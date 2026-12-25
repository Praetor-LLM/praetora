import { useMemo, useState } from 'react';
import { endpoints } from '../api/endpoints';
import { type AuditEvent } from '../api/types';
import { Page } from '../layout/Shell';
import { dateTime, relative } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useSession } from '../session';
import { Icon } from '../ui/Icon';
import { Card, Empty, ErrorState, Json, Loading, Modal, NeedsScope, StatusBadge } from '../ui/primitives';

const PAGE = 100;

export function Audit() {
  const { api, can } = useSession();
  const [before, setBefore] = useState<string[]>([]);
  const cursor = before[before.length - 1];
  const events = useLoad(
    async () => (await endpoints.auditEvents(api, { limit: PAGE, ...(cursor ? { before: cursor } : {}) })).events,
    [api, cursor],
  );
  const [filter, setFilter] = useState('');
  const [outcome, setOutcome] = useState('');
  const [open, setOpen] = useState<AuditEvent | null>(null);

  const actions = useMemo(() => [...new Set((events.data ?? []).map((e) => e.action))].sort(), [events.data]);
  const shown = (events.data ?? []).filter(
    (e) => (filter === '' || e.action === filter) && (outcome === '' || e.outcome === outcome),
  );

  if (!can('audit:read')) {
    return (
      <Page title="Audit log">
        <Card>
          <NeedsScope scopes={['audit:read']} />
        </Card>
      </Page>
    );
  }

  return (
    <Page
      title="Audit log"
      subtitle="Append-only record of configuration changes in this tenant scope. Metadata is safe by design: no keys, prompts or content."
    >
      <Card flush>
        <div className="row" style={{ padding: 14 }}>
          <Icon name="filter" size={16} />
          <select
            className="select"
            style={{ width: 240 }}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            aria-label="Action"
          >
            <option value="">All actions</option>
            {actions.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <select
            className="select"
            style={{ width: 160 }}
            value={outcome}
            onChange={(e) => setOutcome(e.target.value)}
            aria-label="Outcome"
          >
            <option value="">Any outcome</option>
            <option value="success">success</option>
            <option value="failure">failure</option>
            <option value="denied">denied</option>
          </select>
          <span className="muted small">Filters apply to the loaded page.</span>
        </div>
        <ErrorState error={events.error} onRetry={events.reload} />
        {events.loading ? (
          <div style={{ padding: 18 }}>
            <Loading rows={6} />
          </div>
        ) : shown.length === 0 ? (
          <Empty icon="shield" title="No audit events" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Outcome</th>
                  <th>Actor</th>
                  <th>API key</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((e) => (
                  <tr key={e.id} className="clickable" onClick={() => setOpen(e)}>
                    <td className="nowrap" title={dateTime(e.occurredAt)}>
                      {relative(e.occurredAt)}
                    </td>
                    <td className="mono small">{e.action}</td>
                    <td>
                      {e.targetType}
                      {e.targetId && <span className="muted mono small"> {e.targetId.slice(0, 18)}</span>}
                    </td>
                    <td>
                      <StatusBadge status={e.outcome} />
                    </td>
                    <td>{e.actorId ?? '—'}</td>
                    <td className="mono small">{e.apiKeyId ? `${e.apiKeyId.slice(0, 8)}…` : '—'}</td>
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
            disabled={(events.data ?? []).length < PAGE}
            onClick={() => setBefore((b) => [...b, events.data![events.data!.length - 1]!.occurredAt])}
          >
            Older
          </button>
        </div>
      </Card>
      {open && (
        <Modal title={open.action} onClose={() => setOpen(null)}>
          <div className="stack">
            <dl className="kv">
              <dt>Event ID</dt>
              <dd className="mono">{open.id}</dd>
              <dt>Occurred</dt>
              <dd>{dateTime(open.occurredAt)}</dd>
              <dt>Outcome</dt>
              <dd>
                <StatusBadge status={open.outcome} />
              </dd>
              <dt>Target</dt>
              <dd>
                {open.targetType} <span className="mono">{open.targetId ?? ''}</span>
              </dd>
              <dt>Actor</dt>
              <dd>{open.actorId ?? '—'}</dd>
              <dt>API key ID</dt>
              <dd className="mono">{open.apiKeyId ?? '—'}</dd>
              <dt>Correlation</dt>
              <dd className="mono">{open.correlationId ?? '—'}</dd>
            </dl>
            <div className="small muted">Metadata</div>
            <Json value={open.metadata} />
          </div>
        </Modal>
      )}
    </Page>
  );
}
