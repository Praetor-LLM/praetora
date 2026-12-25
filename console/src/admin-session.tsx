import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { AdminClient, type AdminPermission, type AdminSessionInfo } from './api/admin';
import { ApiError } from './api/client';
import { Icon } from './ui/Icon';
import { ErrorState, Field, Modal } from './ui/primitives';

// Platform administrator session (ADR 0020). The session token lives in an HttpOnly cookie the
// console cannot read; this provider only keeps the non-secret session description and the
// anti-CSRF token. A reload keeps the administrator signed in until the server-side idle or
// absolute timeout.

type Status = 'loading' | 'signed-out' | 'signed-in';

interface AdminState {
  readonly status: Status;
  readonly selectOrganization: ((id?: string) => void) | undefined;
  readonly info: AdminSessionInfo | null;
  readonly client: AdminClient;
  readonly can: (...permissions: AdminPermission[]) => boolean;
  // Runs an admin action; if the API asks for a fresh second-factor check, prompts for it and
  // retries once.
  readonly run: <T>(action: () => Promise<T>) => Promise<T>;
  readonly refresh: () => Promise<void>;
  readonly signOut: () => Promise<void>;
  // Shown once after enrollment, then cleared.
  readonly recoveryCodes: string[] | null;
  readonly setRecoveryCodes: (codes: string[] | null) => void;
}

const AdminContext = createContext<AdminState | null>(null);

export function AdminSessionProvider({
  children,
  client: injected,
  selectOrganization,
  onSessionExpired,
}: {
  children: ReactNode;
  client?: AdminClient;
  selectOrganization?: (id?: string) => void;
  onSessionExpired?: () => void;
}) {
  const client = useMemo(() => injected ?? new AdminClient(), [injected]);
  const [blocked, setBlocked] = useState<'denied' | 'expired'>();
  useEffect(
    () =>
      client.onInvalidation((reason) => {
        if (client.organizationId) setBlocked(reason);
      }),
    [client],
  );
  useEffect(() => {
    if (blocked === 'expired') onSessionExpired?.();
  }, [blocked, onSessionExpired]);
  const [status, setStatus] = useState<Status>('loading');
  const [info, setInfo] = useState<AdminSessionInfo | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [stepUp, setStepUp] = useState<{ resolve: () => void; reject: (e: unknown) => void } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await client.session();
      setInfo(next);
      setStatus('signed-in');
    } catch (err: unknown) {
      if (client.organizationId) {
        setBlocked(err instanceof ApiError && err.status === 401 ? 'expired' : 'denied');
        return;
      }
      if (err instanceof ApiError && (err.status === 401 || err.status === 0)) {
        setInfo(null);
        setStatus('signed-out');
        client.forgetCsrf();
        return;
      }
      throw err;
    }
  }, [client]);

  useEffect(() => {
    let active = true;
    client.session().then(
      (next) => {
        if (!active) return;
        if (client.organizationId && next.stage !== 'active') {
          setBlocked('expired');
          return;
        }
        setInfo(next);
        setStatus('signed-in');
      },
      (err: unknown) => {
        if (!active) return;
        if (client.organizationId) setBlocked(err instanceof ApiError && err.status === 401 ? 'expired' : 'denied');
        else setStatus('signed-out');
      },
    );
    return () => {
      active = false;
    };
  }, [client]);

  const signOut = useCallback(async () => {
    try {
      await client.logout();
    } finally {
      client.forgetCsrf();
      setInfo(null);
      setStatus('signed-out');
    }
  }, [client]);

  const run = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T> => {
      try {
        return await action();
      } catch (err: unknown) {
        if (err instanceof ApiError && err.code === 'admin_unauthenticated') {
          setInfo(null);
          setStatus('signed-out');
        }
        if (!(err instanceof ApiError) || err.code !== 'step_up_required') throw err;
        if (client.organizationId && info?.admin.mfaEnabled === false) {
          // An external-only member needs fresh assurance from the host.
          setBlocked('expired');
          throw err;
        }
        await new Promise<void>((resolve, reject) => setStepUp({ resolve, reject }));
        return action();
      }
    },
    [client.organizationId, info?.admin.mfaEnabled],
  );

  const can = useCallback(
    (...permissions: AdminPermission[]) =>
      info !== null && info.stage === 'active' && permissions.every((p) => info.admin.permissions.includes(p)),
    [info],
  );

  const value = useMemo(
    () => ({ status, info, client, can, run, refresh, signOut, recoveryCodes, setRecoveryCodes, selectOrganization }),
    [status, info, client, can, run, refresh, signOut, recoveryCodes, selectOrganization],
  );

  if (blocked)
    return (
      <main className="stack" style={{ padding: 32 }}>
        <h1 role="alert">{blocked === 'expired' ? 'Session expired' : 'Organization access unavailable'}</h1>
        {selectOrganization ? (
          <button type="button" className="btn" onClick={() => selectOrganization()}>
            Return to account
          </button>
        ) : (
          <p>Sign in again or select an available organization.</p>
        )}
      </main>
    );
  return (
    <AdminContext.Provider value={value}>
      {children}
      {stepUp && (
        <StepUpDialog
          client={client}
          onDone={() => {
            setStepUp(null);
            stepUp.resolve();
          }}
          onCancel={() => {
            setStepUp(null);
            stepUp.reject(new ApiError(403, 'step_up_cancelled', 'Confirmation cancelled'));
          }}
        />
      )}
    </AdminContext.Provider>
  );
}

function StepUpDialog({ client, onDone, onCancel }: { client: AdminClient; onDone: () => void; onCancel: () => void }) {
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const submit = async () => {
    setPending(true);
    setError(undefined);
    try {
      await client.stepUp(useRecovery ? { recoveryCode: code } : { code });
      onDone();
    } catch (err: unknown) {
      setError(err);
      setCode('');
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal
      title="Confirm it's you"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={pending || (useRecovery ? code.length < 10 : !/^\d{6}$/.test(code))}
            onClick={() => void submit()}
          >
            {pending && <span className="spinner" />}
            Confirm
          </button>
        </>
      }
    >
      <form
        className="stack"
        style={{ gap: 14 }}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="text-2" style={{ margin: 0 }}>
          <Icon name="shield" size={15} /> This action changes accounts, keys or tenant status. Enter the current code
          from your authenticator app.
        </p>
        <Field label={useRecovery ? 'Recovery code' : 'Authenticator code'}>
          <input
            className="input mono"
            id="step-up-code"
            inputMode={useRecovery ? 'text' : 'numeric'}
            autoComplete="one-time-code"
            maxLength={useRecovery ? 16 : 6}
            value={code}
            onChange={(e) => setCode(useRecovery ? e.target.value : e.target.value.replace(/\D/g, ''))}
          />
        </Field>
        <button
          type="button"
          className="btn ghost sm"
          style={{ alignSelf: 'flex-start' }}
          onClick={() => setUseRecovery((u) => !u)}
        >
          {useRecovery ? 'Use an authenticator code' : 'Use a recovery code instead'}
        </button>
        <ErrorState error={error} />
      </form>
    </Modal>
  );
}

export function useAdmin(): AdminState {
  const state = useContext(AdminContext);
  if (state === null) throw new Error('AdminSessionProvider missing');
  return state;
}

export function useSignedInAdmin(): AdminState & { info: AdminSessionInfo } {
  const state = useAdmin();
  if (state.info === null) throw new Error('No administrator session');
  return state as AdminState & { info: AdminSessionInfo };
}
