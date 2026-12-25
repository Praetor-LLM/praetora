import { useEffect, useState } from 'react';
import { endpoints } from '../api/endpoints';
import { type Job } from '../api/types';
import { Page } from '../layout/Shell';
import { dateTime, num, relative } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useSession } from '../session';
import {
  Card,
  Confirm,
  Empty,
  ErrorState,
  Json,
  Loading,
  Modal,
  NeedsScope,
  StatusBadge,
  useToast,
} from '../ui/primitives';

const PAGE = 25;

export function Jobs() {
  const { api, can } = useSession();
  const toast = useToast();
  const [before, setBefore] = useState<string[]>([]);
  const cursor = before[before.length - 1];
  const jobs = useLoad(
    async () => (await endpoints.jobs(api, { limit: PAGE, ...(cursor ? { before: cursor } : {}) })).jobs,
    [api, cursor],
  );
  const [detail, setDetail] = useState<Job | null>(null);
  const [cancel, setCancel] = useState<Job | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const active = (jobs.data ?? []).some((j) => j.status === 'queued' || j.status === 'running');
  const { reload } = jobs;

  useEffect(() => {
    if (!active) return;
    const t = setInterval(reload, 2500);
    return () => clearInterval(t);
  }, [active, reload]);

  if (!can('jobs:read')) {
    return (
      <Page title="Jobs">
        <Card>
          <NeedsScope scopes={['jobs:read']} />
        </Card>
      </Page>
    );
  }

  const doCancel = async () => {
    if (!cancel) return;
    setPending(true);
    setError(undefined);
    try {
      const updated = await endpoints.cancelJob(api, cancel.id);
      toast(updated.status === 'cancelled' ? 'Job cancelled' : 'Cancellation requested');
      setCancel(null);
      setDetail(null);
      jobs.reload();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Page
      title="Jobs"
      subtitle="Durable background work in this tenant scope, such as document ingestion. Payloads are never shown."
    >
      <Card flush>
        <ErrorState error={jobs.error} onRetry={jobs.reload} />
        {jobs.loading && !jobs.data ? (
          <div style={{ padding: 18 }}>
            <Loading />
          </div>
        ) : (jobs.data ?? []).length === 0 ? (
          <Empty icon="layers" title="No jobs" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th className="num">Attempts</th>
                  <th>Error</th>
                  <th>Created</th>
                  <th>Finished</th>
                </tr>
              </thead>
              <tbody>
                {jobs.data!.map((j) => (
                  <tr key={j.id} className="clickable" onClick={() => setDetail(j)}>
                    <td className="mono small">{j.id.slice(0, 8)}…</td>
                    <td>{j.type}</td>
                    <td>
                      <StatusBadge status={j.cancelRequested && j.status === 'running' ? 'cancelling' : j.status} />
                    </td>
                    <td className="num">
                      {j.attempts}/{j.maxAttempts}
                    </td>
                    <td className="mono small">{j.errorCode ?? '—'}</td>
                    <td className="nowrap">{relative(j.createdAt)}</td>
                    <td className="nowrap">{relative(j.finishedAt)}</td>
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
            disabled={(jobs.data ?? []).length < PAGE}
            onClick={() => setBefore((b) => [...b, jobs.data![jobs.data!.length - 1]!.createdAt])}
          >
            Older
          </button>
        </div>
      </Card>
      {detail && (
        <Modal
          title={`Job ${detail.id.slice(0, 8)}`}
          onClose={() => setDetail(null)}
          footer={
            can('jobs:manage') &&
            (detail.status === 'queued' || detail.status === 'running') &&
            !detail.cancelRequested && (
              <button type="button" className="btn danger" onClick={() => setCancel(detail)}>
                Cancel job
              </button>
            )
          }
        >
          <div className="stack">
            <dl className="kv">
              <dt>ID</dt>
              <dd className="mono">{detail.id}</dd>
              <dt>Type</dt>
              <dd>{detail.type}</dd>
              <dt>Status</dt>
              <dd>
                <StatusBadge status={detail.status} />
                {detail.cancelRequested && ' · cancel requested'}
              </dd>
              <dt>Attempts</dt>
              <dd>
                {detail.attempts} of {detail.maxAttempts}
              </dd>
              <dt>Error code</dt>
              <dd className="mono">{detail.errorCode ?? '—'}</dd>
              <dt>Payload size</dt>
              <dd>{num(detail.payloadBytes)} bytes (contents hidden)</dd>
              <dt>Correlation</dt>
              <dd className="mono">{detail.correlationId ?? '—'}</dd>
              <dt>Scope</dt>
              <dd>
                {detail.customerTenantId ?? 'product'}
                {detail.resourceScope && ` › ${detail.resourceScope.type}:${detail.resourceScope.id}`}
              </dd>
              <dt>Created</dt>
              <dd>{dateTime(detail.createdAt)}</dd>
              <dt>Started</dt>
              <dd>{dateTime(detail.startedAt)}</dd>
              <dt>Finished</dt>
              <dd>{dateTime(detail.finishedAt)}</dd>
            </dl>
            {detail.result !== null && detail.result !== undefined && <Json value={detail.result} />}
          </div>
        </Modal>
      )}
      {cancel && (
        <Confirm
          title="Cancel job?"
          confirmLabel="Cancel job"
          danger
          pending={pending}
          error={error}
          onClose={() => setCancel(null)}
          onConfirm={() => void doCancel()}
        >
          A queued job is cancelled immediately. A running job is asked to stop at its next checkpoint.
        </Confirm>
      )}
    </Page>
  );
}
