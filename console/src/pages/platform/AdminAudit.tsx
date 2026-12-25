import { useState } from 'react';
import { useSignedInAdmin } from '../../admin-session';
import { type AdminAuditEvent } from '../../api/admin';
import { Page } from '../../layout/Shell';
import { dateTime, relative } from '../../lib/format';
import { useLoad } from '../../lib/useLoad';
import { Icon } from '../../ui/Icon';
import { Card, Empty, ErrorState, Json, Loading, Modal, NeedsAdmin, StatusBadge } from '../../ui/primitives';

export function AdminAudit() {
  const { client, run, can } = useSignedInAdmin();
  const [before, setBefore] = useState<string[]>([]);
  const cursor = before[before.length - 1];
  const events = useLoad(
    async () =>
      can('audit:read') ? (await run(() => client.auditEvents(cursor ? { before: cursor } : {}))).events : null,
    [client, cursor],
  );
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<AdminAuditEvent | null>(null);

  if (events.data === null) {
    return (
      <Page title="Audit trail">
        <Card>
          <NeedsAdmin permissions={['audit:read']} />
        </Card>
      </Page>
    );
  }
  const shown = (events.data ?? []).filter((e) =>
    filter === ''
      ? true
      : `${e.action} ${e.actorUsername ?? ''} ${e.outcome}`.toLowerCase().includes(filter.toLowerCase()),
  );

  return (
    <Page
      title="Audit trail"
      subtitle="Append-only record of administrator activity: sign-ins, failures, account changes and every tenant change made here or with the CLI."
    >
      <Card flush>
        <div className="row" style={{ padding: 14 }}>
          <div className="search" style={{ width: 300 }}>
            <Icon name="filter" size={16} />
            <input
              className="input"
              id="audit-filter"
              placeholder="Filter: action, user or outcome"
              aria-label="Filter audit events"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <span className="muted small">Filters apply to the loaded page.</span>
        </div>
        <ErrorState error={events.error} onRetry={events.reload} />
        {events.loading && !events.data ? (
          <div style={{ padding: 18 }}>
            <Loading rows={6} />
          </div>
        ) : shown.length === 0 ? (
          <Empty icon="shield" title="No events" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Action</th>
                  <th>Administrator</th>
                  <th>Target</th>
                  <th>Outcome</th>
                  <th>IP address</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((e) => (
                  <tr key={e.id} className="clickable" onClick={() => setOpen(e)}>
                    <td className="nowrap" title={dateTime(e.occurredAt)}>
                      {relative(e.occurredAt)}
                    </td>
                    <td className="mono small">{e.action}</td>
                    <td>{e.actorUsername ?? <span className="muted">unknown user</span>}</td>
                    <td className="small">
                      {e.targetType}{' '}
                      <span className="mono muted">
                        {String(e.metadata['target_username'] ?? e.targetId ?? '').slice(0, 36)}
                      </span>
                      {typeof e.metadata['product'] === 'string' && (
                        <span className="muted"> in {e.metadata['product']}</span>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={e.outcome} />
                    </td>
                    <td className="mono small">{e.ipAddress ?? '—'}</td>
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
            disabled={(events.data ?? []).length < 100}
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
              <dt>When</dt>
              <dd>{dateTime(open.occurredAt)}</dd>
              <dt>Administrator</dt>
              <dd>{open.actorUsername ?? '—'}</dd>
              <dt>Outcome</dt>
              <dd>
                <StatusBadge status={open.outcome} />
              </dd>
              <dt>Target</dt>
              <dd>
                {open.targetType} <span className="mono">{open.targetId ?? ''}</span>
              </dd>
              <dt>IP address</dt>
              <dd className="mono">{open.ipAddress ?? '—'}</dd>
              <dt>Correlation</dt>
              <dd className="mono">{open.correlationId}</dd>
            </dl>
            <Json value={open.metadata} />
          </div>
        </Modal>
      )}
    </Page>
  );
}
