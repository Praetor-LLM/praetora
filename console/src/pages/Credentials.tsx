import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { endpoints } from '../api/endpoints';
import { BYOK_PROVIDERS, type ByokProvider, type Credential, MODEL_ID_PATTERN, SEARCH_PROVIDERS } from '../api/types';
import { Page } from '../layout/Shell';
import { dateTime, humanize, relative } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useSession } from '../session';
import { Icon } from '../ui/Icon';
import {
  Badge,
  Callout,
  Card,
  Confirm,
  Empty,
  ErrorState,
  Field,
  Loading,
  Modal,
  NeedsScope,
  StatusBadge,
  useToast,
} from '../ui/primitives';

export const PROVIDER_NAMES: Record<string, string> = {
  brave: 'Brave Search',
  tavily: 'Tavily (web search)',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  mistral: 'Mistral',
};

const STATUS_HELP: Record<string, string> = {
  provisioning: 'Being registered with the gateway. It becomes active when provisioning finishes.',
  active: 'Used for requests to this provider.',
  disabled: 'Kept but not used. Enable it again at any time.',
  invalid: 'The provider rejected the key. Rotate it with a working key.',
  failed: 'Provisioning failed. Rotate or delete it; operators can run credential reconciliation.',
  deleting: 'Being removed from the gateway.',
};

type Dialog =
  { kind: 'add' } | { kind: 'rotate' | 'delete' | 'disable' | 'attest' | 'revoke'; credential: Credential } | null;

export function Credentials() {
  const { api, can, context } = useSession();
  const toast = useToast();
  const list = useLoad(async () => (await endpoints.credentials(api)).credentials, [api]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<unknown>(undefined);
  const manage = can('credentials:manage');

  if (!can('credentials:read')) {
    return (
      <Page title="Credentials">
        <Card>
          <NeedsScope scopes={['credentials:read']} />
        </Card>
      </Page>
    );
  }

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setPending(true);
    setActionError(undefined);
    try {
      await fn();
      toast(label);
      setDialog(null);
      list.reload();
    } catch (err: unknown) {
      setActionError(err);
    } finally {
      setPending(false);
    }
  };

  const close = () => {
    setDialog(null);
    setActionError(undefined);
  };

  return (
    <Page
      title="Credentials"
      subtitle={
        <>
          Bring-your-own provider keys for{' '}
          <strong>{context.customerTenantId ? `customer ${context.customerTenantId}` : 'the product'}</strong>. Keys go
          straight to the AI gateway; the platform keeps only an opaque reference and up to the last four characters.
        </>
      }
      actions={
        manage && (
          <button type="button" className="btn primary" onClick={() => setDialog({ kind: 'add' })}>
            <Icon name="plus" size={16} /> Add credential
          </button>
        )
      }
    >
      <div className="stack">
        <ErrorState error={list.error} onRetry={list.reload} />
        {list.loading ? (
          <Card>
            <Loading />
          </Card>
        ) : (list.data ?? []).length === 0 ? (
          <Card>
            <Empty icon="key" title="No credentials at this level">
              {context.customerTenantId
                ? 'Without one, requests use the product credential only if the model policy allows credential fallback.'
                : 'Add a provider key so requests can reach a model.'}
            </Empty>
          </Card>
        ) : (
          <div className="grid g-3">
            {list.data!.map((c) => (
              <Card
                key={c.id}
                title={
                  <span className="row" style={{ gap: 8 }}>
                    <span
                      className="li-icon"
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: 10,
                        display: 'grid',
                        placeItems: 'center',
                        background: 'var(--surface-3)',
                      }}
                    >
                      <Icon name="key" size={15} />
                    </span>
                    <span>{PROVIDER_NAMES[c.provider] ?? c.provider}</span>
                  </span>
                }
                actions={<StatusBadge status={c.status} />}
              >
                <div className="mono" style={{ fontSize: 18, letterSpacing: '0.08em' }}>
                  •••• •••• {c.keyHint ?? '----'}
                </div>
                <p className="small muted" style={{ minHeight: 36 }}>
                  {STATUS_HELP[c.status]}
                  {c.lastErrorCode && (
                    <>
                      {' '}
                      Last error: <span className="mono">{humanize(c.lastErrorCode)}</span>.
                    </>
                  )}
                </p>
                <dl className="kv small">
                  <dt>Mode</dt>
                  <dd>{humanize(c.mode)}</dd>
                  <dt>Default model</dt>
                  <dd className="mono">{c.defaultModel ?? '—'}</dd>
                  <dt>Created</dt>
                  <dd>{dateTime(c.createdAt)}</dd>
                  <dt>Rotated</dt>
                  <dd>{c.rotatedAt ? relative(c.rotatedAt) : 'never'}</dd>
                  <dt>Zero retention</dt>
                  <dd>
                    {c.zeroRetentionAttestedAt ? (
                      <span title={dateTime(c.zeroRetentionAttestedAt)}>
                        <Badge tone="good">Attested</Badge> {relative(c.zeroRetentionAttestedAt)}
                      </span>
                    ) : (
                      <span className="muted">Not attested</span>
                    )}
                  </dd>
                </dl>
                {manage && (
                  <div className="row" style={{ marginTop: 14 }}>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setDialog({ kind: 'rotate', credential: c })}
                    >
                      <Icon name="refresh" size={14} /> Rotate
                    </button>
                    {c.status === 'disabled' ? (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={pending}
                        onClick={() => void act('Credential enabled', () => endpoints.enableCredential(api, c.id))}
                      >
                        Enable
                      </button>
                    ) : (
                      c.status === 'active' && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setDialog({ kind: 'disable', credential: c })}
                        >
                          Disable
                        </button>
                      )
                    )}
                    {c.zeroRetentionAttestedAt ? (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => setDialog({ kind: 'revoke', credential: c })}
                      >
                        Revoke attestation
                      </button>
                    ) : (
                      c.status === 'active' && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setDialog({ kind: 'attest', credential: c })}
                        >
                          <Icon name="shield" size={14} /> Attest zero retention
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      className="btn sm danger"
                      onClick={() => setDialog({ kind: 'delete', credential: c })}
                      aria-label={`Delete ${c.provider} credential`}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                )}
              </Card>
            ))}
          </div>
        )}
        {(list.data ?? []).some((c) => c.status === 'invalid' || c.status === 'failed') && (
          <Callout tone="warn">
            A credential needs attention. See the{' '}
            <Link to="/platform/runbooks">invalid or revoked credentials runbook</Link>.
          </Callout>
        )}
        <ErrorState error={dialog === null ? actionError : undefined} />
      </div>

      {dialog?.kind === 'add' && (
        <KeyForm
          title="Add provider credential"
          withProvider
          pending={pending}
          error={actionError}
          onClose={close}
          onSubmit={(provider, apiKey, defaultModel) =>
            void act('Credential added', () =>
              endpoints.createCredential(api, {
                provider: provider!,
                apiKey,
                ...(defaultModel ? { defaultModel } : {}),
              }),
            )
          }
        />
      )}
      {dialog?.kind === 'rotate' && (
        <KeyForm
          title={`Rotate ${dialog.credential.provider} key`}
          notice={
            dialog.credential.zeroRetentionAttestedAt
              ? 'Rotating clears the zero data retention attestation: the new key may belong to another provider account. Attest again after rotating if it applies.'
              : undefined
          }
          pending={pending}
          error={actionError}
          onClose={close}
          onSubmit={(_, apiKey) =>
            void act('Credential rotated', () => endpoints.rotateCredential(api, dialog.credential.id, apiKey))
          }
        />
      )}
      {dialog?.kind === 'attest' && (
        <AttestDialog
          credential={dialog.credential}
          pending={pending}
          error={actionError}
          onClose={close}
          onConfirm={() =>
            void act('Zero data retention attested', () => endpoints.attestZeroRetention(api, dialog.credential.id))
          }
        />
      )}
      {dialog?.kind === 'revoke' && (
        <Confirm
          title="Revoke the zero retention attestation?"
          confirmLabel="Revoke attestation"
          pending={pending}
          error={actionError}
          onClose={close}
          onConfirm={() =>
            void act('Attestation revoked', () => endpoints.revokeZeroRetention(api, dialog.credential.id))
          }
        >
          Requests marked as containing personal data stop using this <strong>{dialog.credential.provider}</strong> key
          until zero data retention is attested again.
        </Confirm>
      )}
      {dialog?.kind === 'disable' && (
        <Confirm
          title="Disable credential?"
          confirmLabel="Disable"
          pending={pending}
          error={actionError}
          onClose={close}
          onConfirm={() =>
            void act('Credential disabled', () => endpoints.disableCredential(api, dialog.credential.id))
          }
        >
          Requests to <strong>{dialog.credential.provider}</strong> at this level stop using this key until it is
          enabled again.
        </Confirm>
      )}
      {dialog?.kind === 'delete' && (
        <Confirm
          title="Delete credential?"
          confirmLabel="Delete credential"
          danger
          pending={pending}
          error={actionError}
          onClose={close}
          onConfirm={() => void act('Credential deleted', () => endpoints.deleteCredential(api, dialog.credential.id))}
        >
          The key ending in <span className="mono">{dialog.credential.keyHint}</span> is removed from the gateway. This
          cannot be undone.
        </Confirm>
      )}
    </Page>
  );
}

// The owner states that zero data retention is enabled on the provider account behind the key
// (ADR 0027). The platform cannot check it, so the statement must be ticked explicitly; the audit
// log records who attested and when.
function AttestDialog({
  credential,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  credential: Credential;
  pending: boolean;
  error: unknown;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const provider = PROVIDER_NAMES[credential.provider] ?? credential.provider;
  return (
    <Modal
      title="Attest zero data retention"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={!confirmed || pending} onClick={onConfirm}>
            {pending && <span className="spinner" />}
            Attest
          </button>
        </>
      }
    >
      <div className="stack">
        <p>
          Requests marked as containing personal data run only on provider keys with this attestation. The platform
          cannot verify it with {provider}; you are confirming it, and the audit log records who did and when.
        </p>
        <label className="check">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          Zero data retention is enabled by {provider} on the account behind the key ending in{' '}
          <span className="mono">{credential.keyHint ?? '----'}</span>.
        </label>
        <ErrorState error={error} />
      </div>
    </Modal>
  );
}

// Collects a provider key. The value lives only in this form's state and is cleared on submit
// and on close; it is never logged, stored or shown again.
function KeyForm({
  title,
  withProvider = false,
  notice,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  title: string;
  withProvider?: boolean;
  notice?: string | undefined;
  pending: boolean;
  error: unknown;
  onClose: () => void;
  onSubmit: (provider: ByokProvider | undefined, apiKey: string, defaultModel: string) => void;
}) {
  const [provider, setProvider] = useState<ByokProvider>('openai');
  const [apiKey, setApiKey] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const keyProblem =
    apiKey === ''
      ? undefined
      : apiKey.length < 8
        ? 'At least 8 characters'
        : !/^[\x21-\x7e]+$/.test(apiKey)
          ? 'Printable characters without spaces'
          : undefined;
  const hasModels = withProvider && !(SEARCH_PROVIDERS as readonly string[]).includes(provider);
  const modelProblem =
    hasModels && defaultModel !== '' && !MODEL_ID_PATTERN.test(defaultModel) ? 'Use provider/model' : undefined;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const value = apiKey;
    setApiKey('');
    onSubmit(withProvider ? provider : undefined, value, hasModels ? defaultModel : '');
  };
  return (
    <Modal
      title={title}
      onClose={() => {
        setApiKey('');
        onClose();
      }}
    >
      <form className="stack" style={{ gap: 14 }} onSubmit={submit} autoComplete="off">
        {notice && <Callout tone="warn">{notice}</Callout>}
        {withProvider && (
          <Field label="Provider">
            <select className="select" value={provider} onChange={(e) => setProvider(e.target.value as ByokProvider)}>
              {BYOK_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_NAMES[p]}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field
          label="Provider API key"
          hint="Sent once to the platform, which hands it to the gateway. It is never shown again."
          error={keyProblem}
        >
          <input
            className="input mono"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            aria-invalid={keyProblem !== undefined}
          />
        </Field>
        {hasModels && (
          <Field label="Default model (optional)" error={modelProblem}>
            <input
              className="input mono"
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value.trim())}
              placeholder={`${provider}/…`}
            />
          </Field>
        )}
        <ErrorState error={error} />
        <div className="modal-foot" style={{ marginTop: 4 }}>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn primary"
            disabled={pending || apiKey === '' || keyProblem !== undefined || modelProblem !== undefined}
          >
            {pending && <span className="spinner" />}
            {withProvider ? 'Add credential' : 'Rotate key'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
