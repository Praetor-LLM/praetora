import { type FormEvent, useEffect, useState } from 'react';
import { useAdmin } from '../../admin-session';
import { ApiError } from '../../api/client';
import { Icon } from '../../ui/Icon';
import { CopyButton, ErrorState, Field } from '../../ui/primitives';
import { QrCode } from '../../ui/QrCode';

// Platform administrator sign-in (ADR 0020): password, then (first time) a new password and an
// authenticator app, then a TOTP code on every later sign-in. Each stage is enforced by the API;
// this component only shows the form for the stage the server reports.

function retryHint(err: unknown): string | null {
  if (err instanceof ApiError && err.code === 'too_many_attempts' && err.retryAfterMs !== null) {
    const minutes = Math.ceil(err.retryAfterMs / 60_000);
    return `Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`;
  }
  return null;
}

export function AdminSignIn() {
  const { info, status, recoveryCodes } = useAdmin();
  if (status === 'loading') {
    return (
      <div className="row" style={{ gap: 10 }}>
        <span className="spinner" /> Checking for an existing session…
      </div>
    );
  }
  if (recoveryCodes !== null) return <RecoveryCodes codes={recoveryCodes} />;
  if (info === null) return <PasswordStep />;
  if (info.stage === 'password_change') return <NewPasswordStep />;
  if (info.stage === 'mfa_enrollment') return <EnrollStep />;
  if (info.stage === 'mfa') return <CodeStep />;
  return null;
}

function PasswordStep() {
  const { client, refresh } = useAdmin();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await client.login(username.trim(), password);
      setPassword('');
      await refresh();
    } catch (err: unknown) {
      setPassword('');
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return (
    <form className="stack" style={{ gap: 14 }} onSubmit={(e) => void submit(e)}>
      <Field label="Username">
        <input
          className="input"
          id="admin-username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
      </Field>
      <Field label="Password">
        <input
          className="input"
          id="admin-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <button type="submit" className="btn primary" disabled={pending || username.trim() === '' || password === ''}>
        {pending && <span className="spinner" />}
        Continue
      </button>
      <ErrorState error={error} />
      {retryHint(error) && <div className="small muted">{retryHint(error)}</div>}
    </form>
  );
}

function NewPasswordStep() {
  const { client, refresh, info, signOut } = useAdmin();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const mismatch = confirm !== '' && confirm !== next;
  const tooShort = next !== '' && next.length < 12;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await client.changePassword(current, next);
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
    <form className="stack" style={{ gap: 14 }} onSubmit={(e) => void submit(e)}>
      <div>
        <div className="strong">Choose your own password</div>
        <p className="small muted" style={{ margin: '4px 0 0' }}>
          Signed in as <strong>{info?.admin.username}</strong> with a one-time password. Pick a long passphrase (12 to
          128 characters) that you do not use anywhere else.
        </p>
      </div>
      <Field label="One-time password">
        <input
          className="input"
          id="current-password"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
      </Field>
      <Field label="New password" error={tooShort ? 'At least 12 characters' : undefined}>
        <input
          className="input"
          id="new-password"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
      </Field>
      <Field label="Repeat new password" error={mismatch ? 'Does not match' : undefined}>
        <input
          className="input"
          id="confirm-password"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </Field>
      <button
        type="submit"
        className="btn primary"
        disabled={pending || current === '' || tooShort || next === '' || mismatch || confirm === ''}
      >
        {pending && <span className="spinner" />}
        Set password
      </button>
      <ErrorState error={error} />
      <button type="button" className="btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={() => void signOut()}>
        Cancel and sign out
      </button>
    </form>
  );
}

function EnrollStep() {
  const { client, refresh, setRecoveryCodes, signOut } = useAdmin();
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Each POST replaces the pending key. Let Strict Mode clean up a discarded
    // effect before sending the request, since ignoring its response is too late.
    queueMicrotask(() => {
      if (cancelled) return;
      client.startEnrollment().then(
        (s) => !cancelled && setSetup(s),
        (err: unknown) => !cancelled && setError(err),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [client]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      const result = await client.confirmEnrollment(code);
      setSetup(null);
      setRecoveryCodes(result.recoveryCodes);
      await refresh();
    } catch (err: unknown) {
      setError(err);
      setCode('');
    } finally {
      setPending(false);
    }
  };

  const grouped = setup?.secret.match(/.{1,4}/g)?.join(' ') ?? '';
  return (
    <form className="stack" style={{ gap: 14 }} onSubmit={(e) => void submit(e)}>
      <div>
        <div className="strong">Set up two-step verification</div>
        <p className="small muted" style={{ margin: '4px 0 0' }}>
          Scan the code with an authenticator app (1Password, Google Authenticator, Microsoft Authenticator, Authy,
          Bitwarden and others). No phone number or email is needed.
        </p>
      </div>
      {setup === null ? (
        error === undefined && (
          <div className="row">
            <span className="spinner" /> Preparing…
          </div>
        )
      ) : (
        <div className="row" style={{ alignItems: 'flex-start', gap: 18 }}>
          <QrCode value={setup.otpauthUri} label="Authenticator setup QR code" size={168} />
          <div className="stack grow" style={{ gap: 8, minWidth: 180 }}>
            <div className="small muted">Can't scan? Enter this key manually (time-based, 6 digits, 30 seconds):</div>
            <code className="mono" style={{ wordBreak: 'break-all', fontSize: 14 }}>
              {grouped}
            </code>
            <CopyButton text={setup.secret} label="Copy key" />
          </div>
        </div>
      )}
      <Field label="6-digit code from the app">
        <input
          className="input mono"
          id="enroll-code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        />
      </Field>
      <button type="submit" className="btn primary" disabled={pending || setup === null || !/^\d{6}$/.test(code)}>
        {pending && <span className="spinner" />}
        Verify and finish
      </button>
      <ErrorState error={error} />
      <button type="button" className="btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={() => void signOut()}>
        Cancel and sign out
      </button>
    </form>
  );
}

function CodeStep() {
  const { client, refresh, info, signOut } = useAdmin();
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await client.mfa(useRecovery ? { recoveryCode: code } : { code });
      await refresh();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setCode('');
      setPending(false);
    }
  };
  return (
    <form className="stack" style={{ gap: 14 }} onSubmit={(e) => void submit(e)}>
      <div>
        <div className="strong">Two-step verification</div>
        <p className="small muted" style={{ margin: '4px 0 0' }}>
          Enter the code from your authenticator app for <strong>{info?.admin.username}</strong>.
        </p>
      </div>
      <Field label={useRecovery ? 'Recovery code' : 'Authenticator code'}>
        <input
          className="input mono"
          id="mfa-code"
          inputMode={useRecovery ? 'text' : 'numeric'}
          autoComplete="one-time-code"
          maxLength={useRecovery ? 16 : 6}
          value={code}
          onChange={(e) => setCode(useRecovery ? e.target.value : e.target.value.replace(/\D/g, ''))}
        />
      </Field>
      <button
        type="submit"
        className="btn primary"
        disabled={pending || (useRecovery ? code.length < 10 : !/^\d{6}$/.test(code))}
      >
        {pending && <span className="spinner" />}
        Sign in
      </button>
      <ErrorState error={error} />
      {retryHint(error) && <div className="small muted">{retryHint(error)}</div>}
      <div className="row">
        <button type="button" className="btn ghost sm" onClick={() => setUseRecovery((u) => !u)}>
          {useRecovery ? 'Use an authenticator code' : 'Lost your device? Use a recovery code'}
        </button>
        <button type="button" className="btn ghost sm" onClick={() => void signOut()}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone?: () => void }) {
  const { setRecoveryCodes } = useAdmin();
  const [saved, setSaved] = useState(false);
  return (
    <div className="stack" style={{ gap: 14 }}>
      <div>
        <div className="strong">
          <Icon name="key" size={15} /> Save your recovery codes
        </div>
        <p className="small muted" style={{ margin: '4px 0 0' }}>
          Each code signs you in once if you lose your authenticator. Store them in a password manager. They will not be
          shown again.
        </p>
      </div>
      <pre className="code-block" style={{ columns: 2, maxHeight: 'none' }}>
        <CopyButton text={codes.join('\n')} label="Copy all" />
        <code>{codes.join('\n')}</code>
      </pre>
      <label className="check">
        <input type="checkbox" id="codes-saved" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I have
        saved these codes somewhere safe
      </label>
      <button
        type="button"
        className="btn primary"
        disabled={!saved}
        onClick={() => {
          setRecoveryCodes(null);
          onDone?.();
        }}
      >
        Continue to the console
      </button>
    </div>
  );
}
