import { Link } from 'react-router';
import { Page } from '../../layout/Shell';
import { docsHref } from '../../lib/docs-href';
import { Icon, type IconName } from '../../ui/Icon';
import { Card } from '../../ui/primitives';

// Index of docs/runbooks and docs/operations. Each entry opens the document in the console's docs
// viewer, which renders the repository files.
const RUNBOOKS: { file: string; title: string; when: string; icon: IconName }[] = [
  {
    file: 'elevated-error-rates.md',
    title: 'Elevated error rates',
    when: 'Failed requests or 5xx responses rise above the SLO.',
    icon: 'alert',
  },
  {
    file: 'provider-gateway-outage.md',
    title: 'Provider or gateway outage',
    when: 'A provider or the AI gateway is down or throttling.',
    icon: 'zap',
  },
  {
    file: 'invalid-revoked-credentials.md',
    title: 'Invalid or revoked credentials',
    when: 'Credentials show invalid or failed, or ai_invalid_credential spikes.',
    icon: 'key',
  },
  {
    file: 'quota-spikes.md',
    title: 'Quota spikes',
    when: 'A tenant hits quota_exceeded or usage jumps unexpectedly.',
    icon: 'gauge',
  },
  {
    file: 'stuck-jobs.md',
    title: 'Stuck jobs',
    when: 'Jobs stay queued or running, or ingestion stops progressing.',
    icon: 'layers',
  },
  {
    file: 'usage-reconciliation-mismatch.md',
    title: 'Usage reconciliation mismatch',
    when: 'Ledger totals disagree with gateway or provider reports.',
    icon: 'chart',
  },
  {
    file: 'suspected-cross-tenant-exposure.md',
    title: 'Suspected cross-tenant exposure',
    when: 'Any sign that one tenant saw another tenant’s data. Treat as a security incident.',
    icon: 'shield',
  },
];

const OPERATIONS: { file: string; title: string }[] = [
  { file: 'deployment.md', title: 'Deployment' },
  { file: 'upgrading.md', title: 'Upgrade and back up' },
  { file: 'configuration.md', title: 'Configuration' },
  { file: 'gateway-and-byok.md', title: 'Gateway and BYOK' },
  { file: 'secrets-rotation.md', title: 'Secrets rotation' },
  { file: 'monitoring.md', title: 'Optional monitoring' },
  { file: 'performance.md', title: 'Run performance tests' },
  { file: 'slos-and-alerts.md', title: 'SLOs and alerts' },
  { file: 'architecture-and-extension.md', title: 'Architecture and extension points' },
];

export function Runbooks() {
  return (
    <Page
      title="Runbooks"
      subtitle="Incident and operations guides from the repository (docs/runbooks, docs/operations)."
    >
      <div className="stack">
        <div className="grid g-3">
          {RUNBOOKS.map((r) => (
            <Card key={r.file}>
              <div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}>
                <span
                  className="li-icon"
                  style={{
                    display: 'grid',
                    placeItems: 'center',
                    width: 34,
                    height: 34,
                    borderRadius: 10,
                    background: 'var(--surface-3)',
                  }}
                >
                  <Icon name={r.icon} size={16} />
                </span>
                <span className="strong">{r.title}</span>
              </div>
              <p className="text-2 small">{r.when}</p>
              <Link to={docsHref(`runbooks/${r.file}`)} className="small">
                Open runbook <span className="mono muted">docs/runbooks/{r.file}</span>
              </Link>
            </Card>
          ))}
        </div>
        <Card title="Operations guides">
          <div className="list">
            {OPERATIONS.map((o) => (
              <Link key={o.file} to={docsHref(`operations/${o.file}`)} className="list-item">
                <span className="li-icon">
                  <Icon name="book" size={16} />
                </span>
                <span className="li-text">
                  <span className="li-title">{o.title}</span>
                  <span className="li-sub mono">docs/operations/{o.file}</span>
                </span>
              </Link>
            ))}
          </div>
        </Card>
      </div>
    </Page>
  );
}
