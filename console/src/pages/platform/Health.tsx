import { useState } from 'react';
import { fetchHealth } from '../../api/client';
import { Page } from '../../layout/Shell';
import { useLoad } from '../../lib/useLoad';
import { useAdmin } from '../../admin-session';
import { Icon } from '../../ui/Icon';
import { Card, CodeBlock, ErrorState, Loading, StatusBadge, useToast } from '../../ui/primitives';

interface Probe {
  ok: boolean;
  status: number;
  body: unknown;
}

function checks(body: unknown): [string, string][] {
  if (typeof body !== 'object' || body === null) return [];
  const c = (body as { checks?: unknown }).checks;
  if (typeof c !== 'object' || c === null) return [];
  return Object.entries(c as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
}

export function Health() {
  const [checkedAt, setCheckedAt] = useState(new Date());
  const probes = useLoad(async (): Promise<{ live: Probe; ready: Probe }> => {
    setCheckedAt(new Date());
    const [live, ready] = await Promise.all([fetchHealth('/health/live'), fetchHealth('/health/ready')]);
    return { live, ready };
  }, []);

  const probe = (title: string, path: string, p: Probe | undefined, help: string) => (
    <Card
      title={title}
      hint={<span className="mono">{path}</span>}
      actions={p && <StatusBadge status={p.ok ? 'ok' : p.status === 0 ? 'unreachable' : 'failed'} />}
    >
      {probes.loading ? (
        <Loading />
      ) : p ? (
        <div className="stack" style={{ gap: 10 }}>
          <div className="kpi-value">{p.status === 0 ? 'No response' : `HTTP ${p.status}`}</div>
          {checks(p.body).map(([k, v]) => (
            <div key={k} className="row between">
              <span className="text-2">{k}</span>
              <StatusBadge status={v} />
            </div>
          ))}
          <div className="small muted">{help}</div>
        </div>
      ) : null}
    </Card>
  );

  return (
    <Page
      title="Platform health"
      subtitle={`Public health probes of the API this console is served with. Checked ${checkedAt.toLocaleTimeString()}.`}
      actions={
        <button type="button" className="btn" onClick={probes.reload}>
          <Icon name="refresh" size={16} /> Re-check
        </button>
      }
    >
      <div className="stack">
        <div className="grid g-2">
          {probe(
            'Liveness',
            '/health/live',
            probes.data?.live,
            'The process is up. Used by the container health check.',
          )}
          {probe(
            'Readiness',
            '/health/ready',
            probes.data?.ready,
            'Dependencies are reachable. Used by the load balancer before routing traffic.',
          )}
        </div>
        <Reconcile />
      </div>
    </Page>
  );
}

function Reconcile() {
  const { client, run, can } = useAdmin();
  const toast = useToast();
  const [report, setReport] = useState<{ markedFailed: number; deprovisioned: number; errors: number } | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const go = async () => {
    setPending(true);
    setError(undefined);
    try {
      const r = await run(() => client.reconcile());
      setReport(r);
      toast('Reconciliation finished');
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return (
    <Card
      title="Credential reconciliation"
      hint="Retries BYOK provisioning or deletion stuck in provisioning, failed or deleting. Safe to run repeatedly."
    >
      <div className="stack" style={{ gap: 12 }}>
        {can('operations:run') ? (
          <button
            type="button"
            className="btn primary"
            style={{ alignSelf: 'flex-start' }}
            disabled={pending}
            onClick={() => void go()}
          >
            {pending ? <span className="spinner" /> : <Icon name="refresh" size={14} />}
            Run reconciliation now
          </button>
        ) : (
          <>
            <div className="small muted">Your account cannot run operations. The same task from the server:</div>
            <CodeBlock>pnpm admin credentials:reconcile</CodeBlock>
          </>
        )}
        {report && (
          <div className="row small text-2">
            <span>
              <b>{report.markedFailed}</b> marked failed
            </span>
            <span>
              <b>{report.deprovisioned}</b> deprovisioned
            </span>
            <span>
              <b>{report.errors}</b> errors
            </span>
          </div>
        )}
        <ErrorState error={error} />
      </div>
    </Card>
  );
}
