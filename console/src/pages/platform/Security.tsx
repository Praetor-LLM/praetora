import { type FormEvent, useState } from 'react';
import { useSignedInAdmin } from '../../admin-session';
import { Page } from '../../layout/Shell';
import { dateTime, relative } from '../../lib/format';
import { useLoad } from '../../lib/useLoad';
import { Icon } from '../../ui/Icon';
import { Badge, Callout, Card, CodeBlock, ErrorState, Field, Loading, Modal, useToast } from '../../ui/primitives';

// Self-service account security for the signed-in administrator.
export function Security() {
  const { info } = useSignedInAdmin();
  return (
    <Page title="My security" subtitle="Your password, two-step verification and active sessions.">
      <div className="stack">
        <div className="grid g-2">
          <Card title="Account">
            <dl className="kv">
              <dt>Username</dt>
              <dd className="mono">{info.admin.username}</dd>
              <dt>Name</dt>
              <dd>{info.admin.displayName}</dd>
              <dt>Role</dt>
              <dd>
                <Badge tone="accent">{info.admin.role}</Badge>
              </dd>
              <dt>Permissions</dt>
              <dd>
                <div className="chips">
                  {info.admin.permissions.map((p) => (
                    <Badge key={p}>{p}</Badge>
                  ))}
                </div>
              </dd>
              <dt>Session ends</dt>
              <dd>
                {dateTime(info.session.expiresAt)}, or after {info.idleTimeoutMinutes} minutes without activity
              </dd>
            </dl>
          </Card>
          <RecoveryCard remaining={info.recoveryCodesRemaining ?? 0} />
        </div>
        <div className="grid g-2">
          <PasswordCard />
          <SessionsCard />
        </div>
      </div>
    </Page>
  );
}

function PasswordCard() {
  const { client, run, refresh } = useSignedInAdmin();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await run(() => client.changePassword(current, next));
      toast('Password changed. Your other sessions were signed out.');
      await refresh();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setCurrent('');
      setNext('');
      setConfirm('');
      setPending(false);
    }
  };
  return (
    <Card title="Change password" hint="Every other session is signed out when your password changes.">
      <form className="stack" style={{ gap: 12 }} onSubmit={(e) => void submit(e)}>
        <Field label="Current password">
          <input
            className="input"
            id="sec-current"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </Field>
        <Field
          label="New password"
          hint="12 to 128 characters. A long passphrase works best."
          error={next !== '' && next.length < 12 ? 'At least 12 characters' : undefined}
        >
          <input
            className="input"
            id="sec-new"
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        </Field>
        <Field label="Repeat new password" error={confirm !== '' && confirm !== next ? 'Does not match' : undefined}>
          <input
            className="input"
            id="sec-confirm"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </Field>
        <ErrorState error={error} />
        <button
          type="submit"
          className="btn primary"
          style={{ alignSelf: 'flex-start' }}
          disabled={pending || current === '' || next.length < 12 || confirm !== next}
        >
          {pending && <span className="spinner" />}
          Change password
        </button>
      </form>
    </Card>
  );
}

function RecoveryCard({ remaining }: { remaining: number }) {
  const { client, run, refresh } = useSignedInAdmin();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const regenerate = async () => {
    setPending(true);
    setError(undefined);
    try {
      setCodes((await run(() => client.regenerateRecoveryCodes())).recoveryCodes);
      await refresh();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return (
    <Card
      title="Two-step verification"
      hint="Authenticator app (TOTP). Recovery codes sign you in if you lose the device."
    >
      <div className="stack" style={{ gap: 12 }}>
        <div className="row">
          <Badge tone="good">On</Badge>
          <span className="text-2">{remaining} of 10 recovery codes left</span>
        </div>
        {remaining <= 3 && <Callout tone="warn">Generate new recovery codes soon.</Callout>}
        <p className="small muted" style={{ margin: 0 }}>
          Lost your authenticator? Sign in with a recovery code, then ask an account manager to reset two-step
          verification so you can set up a new device. If no account manager can, an operator can run{' '}
          <span className="mono">pnpm admin platform-admin:reset</span> on the server.
        </p>
        <ErrorState error={error} />
        <button
          type="button"
          className="btn"
          style={{ alignSelf: 'flex-start' }}
          disabled={pending}
          onClick={() => void regenerate()}
        >
          {pending ? <span className="spinner" /> : <Icon name="refresh" size={14} />}
          Generate new recovery codes
        </button>
      </div>
      {codes && (
        <Modal title="New recovery codes" onClose={() => setCodes(null)}>
          <div className="stack">
            <Callout tone="warn">Your old codes no longer work. Store these now; they are not shown again.</Callout>
            <CodeBlock>{codes.join('\n')}</CodeBlock>
            <div className="modal-foot">
              <button type="button" className="btn primary" onClick={() => setCodes(null)}>
                I have saved them
              </button>
            </div>
          </div>
        </Modal>
      )}
    </Card>
  );
}

function SessionsCard() {
  const { client, run } = useSignedInAdmin();
  const toast = useToast();
  const sessions = useLoad(async () => (await run(() => client.sessions())).sessions, [client]);
  const [error, setError] = useState<unknown>(undefined);
  const revoke = async (id: string) => {
    setError(undefined);
    try {
      await run(() => client.revokeSession(id));
      toast('Session signed out');
      sessions.reload();
    } catch (err: unknown) {
      setError(err);
    }
  };
  return (
    <Card title="Active sessions" hint="Where you are signed in. Sign out anything you do not recognise.">
      <ErrorState error={sessions.error ?? error} onRetry={sessions.reload} />
      {sessions.loading && !sessions.data ? (
        <Loading />
      ) : (
        <div className="list">
          {(sessions.data ?? []).map((s) => (
            <div key={s.id} className="list-item">
              <span className="li-icon">
                <Icon name="server" size={16} />
              </span>
              <span className="li-text">
                <span className="li-title">
                  {s.userAgent?.slice(0, 60) ?? 'Unknown browser'}{' '}
                  {s.current && <Badge tone="accent">this session</Badge>}
                </span>
                <span className="li-sub">
                  {s.ipAddress ?? 'unknown address'} · active {relative(s.lastSeenAt)} · started {relative(s.createdAt)}
                </span>
              </span>
              {!s.current && (
                <button type="button" className="btn sm" onClick={() => void revoke(s.id)}>
                  Sign out
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
