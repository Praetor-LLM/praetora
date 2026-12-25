import { createContext, type ReactNode, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import { type PlatformAction } from '../api/types';
import { humanize } from '../lib/format';
import { Icon, type IconName } from './Icon';

// ---- cards -----------------------------------------------------------------------------------

export function Card({
  title,
  hint,
  actions,
  children,
  className = '',
  flush = false,
}: {
  title?: ReactNode;
  hint?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  flush?: boolean;
}) {
  return (
    <section className={`card ${flush ? 'flush' : ''} ${className}`}>
      {(title !== undefined || actions !== undefined) && (
        <div className="card-head">
          <div className="grow">
            {title !== undefined && <h3>{title}</h3>}
            {hint !== undefined && <p className="hint">{hint}</p>}
          </div>
          {actions !== undefined && <div className="actions">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Kpi({
  label,
  value,
  foot,
  chart,
  loading = false,
}: {
  label: string;
  value: ReactNode;
  foot?: ReactNode;
  chart?: ReactNode;
  loading?: boolean;
}) {
  return (
    <section className="card" aria-busy={loading}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">
        {loading ? <div className="skeleton" style={{ width: 120, height: 28 }} /> : value}
      </div>
      {chart !== undefined && <div style={{ marginTop: 12 }}>{chart}</div>}
      {foot !== undefined && <div className="kpi-foot">{foot}</div>}
    </section>
  );
}

// ---- badges ----------------------------------------------------------------------------------

const TONES: Record<string, 'good' | 'warn' | 'bad' | 'info' | 'accent' | ''> = {
  active: 'good',
  ready: 'good',
  succeeded: 'good',
  success: 'good',
  ok: 'good',
  ga: 'good',
  provisioning: 'info',
  processing: 'info',
  running: 'info',
  queued: 'info',
  in_progress: 'info',
  beta: 'info',
  draft: 'warn',
  disabled: 'warn',
  deleting: 'warn',
  suspended: 'warn',
  stale: 'warn',
  deprecated: 'warn',
  cancelled: '',
  retired: '',
  invalid: 'bad',
  failed: 'bad',
  failure: 'bad',
  error: 'bad',
  denied: 'bad',
};

export function StatusBadge({ status }: { status: string | null | undefined }) {
  const s = status ?? 'unknown';
  return <span className={`badge ${TONES[s] ?? (s.includes('_') ? 'bad' : '')}`}>{humanize(s)}</span>;
}

export function Badge({ children, tone = '', plain = true }: { children: ReactNode; tone?: string; plain?: boolean }) {
  return <span className={`badge ${tone} ${plain ? 'plain' : ''}`}>{children}</span>;
}

// ---- states ----------------------------------------------------------------------------------

export function Empty({
  icon = 'database',
  title,
  children,
}: {
  icon?: IconName;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <Icon name={icon} size={28} />
      <h4>{title}</h4>
      {children !== undefined && <div className="small">{children}</div>}
    </div>
  );
}

export function Loading({ rows = 3 }: { rows?: number }) {
  return (
    <div className="stack" style={{ gap: 10 }} aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton" style={{ width: `${90 - i * 12}%` }} />
      ))}
    </div>
  );
}

const ERROR_HELP: Record<string, string> = {
  unauthenticated: 'The API key was rejected. It may be revoked or expired. Sign in again.',
  tenant_context_denied: 'This key may not act in the selected tenant context. Switch context or use another key.',
  insufficient_scope: 'This key lacks the scope this action needs.',
  network_error: 'Check that the API is running and reachable on this origin.',
  ai_credential_unavailable: 'Add or re-enable a provider credential for the selected model provider.',
  ai_invalid_credential: 'The provider rejected the key. Rotate the credential.',
  ai_policy_denied: 'The model policy, scope or quota does not allow this request.',
  ai_quota_exceeded: 'A quota window is exhausted. Wait for the reset or raise the quota.',
  ai_duplicate_request: 'This idempotency key was already used. Use a new key for a new request.',
  ai_redaction_unsupported:
    'PII redaction cannot handle this content (language, streaming or input type). Nothing was sent to the model.',
  ai_redaction_failed: 'PII detection is unavailable or timed out. Nothing was sent to the model; retry later.',
  payload_too_large:
    'The request is larger than the API accepts (HTTP_BODY_LIMIT, 1 MB by default). Attach smaller files or ask an operator to raise the limit.',
};

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error === undefined || error === null) return null;
  const e =
    error instanceof ApiError
      ? error
      : new ApiError(0, 'client_error', error instanceof Error ? error.message : 'Unexpected error');
  return (
    <div className="callout bad" role="alert">
      <Icon name="alert" />
      <div className="grow">
        <strong>{e.message}</strong>
        <div className="small" style={{ marginTop: 2 }}>
          <span className="mono">{e.code}</span>
          {e.status > 0 && <> · HTTP {e.status}</>}
          {e.correlationId && (
            <>
              {' '}
              · correlation <span className="mono">{e.correlationId}</span>
            </>
          )}
          {e.retryable && <> · retryable{e.retryAfterMs !== null && ` after ${Math.ceil(e.retryAfterMs / 1000)}s`}</>}
        </div>
        {ERROR_HELP[e.code] && <div style={{ marginTop: 6 }}>{ERROR_HELP[e.code]}</div>}
        {e.details.length > 0 && (
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {e.details.map((d, i) => (
              <li key={i}>
                <span className="mono">{d.path || '(body)'}</span>: {d.message}
              </li>
            ))}
          </ul>
        )}
      </div>
      {onRetry && (
        <button type="button" className="btn sm" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Callout({
  tone = 'info',
  icon,
  children,
}: {
  tone?: 'info' | 'warn' | 'bad' | 'accent';
  icon?: IconName;
  children: ReactNode;
}) {
  return (
    <div className={`callout ${tone}`}>
      <Icon name={icon ?? (tone === 'info' || tone === 'accent' ? 'info' : 'alert')} />
      <div className="grow">{children}</div>
    </div>
  );
}

export function NeedsScope({ scopes }: { scopes: readonly PlatformAction[] }) {
  return (
    <Empty icon="lock" title="Not available with your access">
      Requires{' '}
      {scopes.map((s, i) => (
        <span key={s}>
          {i > 0 && ' and '}
          <span className="mono">{s}</span>
        </span>
      ))}
      . Ask a user manager to extend your access to this product.
    </Empty>
  );
}

export function NeedsAdmin({ permissions }: { permissions: readonly string[] }) {
  return (
    <Empty icon="lock" title="Your administrator account cannot see this">
      Requires{' '}
      {permissions.map((s, i) => (
        <span key={s}>
          {i > 0 && ' and '}
          <span className="mono">{s}</span>
        </span>
      ))}
      . An account manager can change your role.
    </Empty>
  );
}

// ---- forms -----------------------------------------------------------------------------------

// A labelled control. Use `group` when the children are several buttons (chips, segmented
// controls): a <label> would forward clicks on its text to the first button.
export function Field({
  label,
  hint,
  error,
  group = false,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | undefined;
  group?: boolean;
  children: ReactNode;
}) {
  const foot = error ? <small className="err">{error}</small> : hint !== undefined ? <small>{hint}</small> : null;
  if (group) {
    return (
      <div className="field" role="group">
        <span>{label}</span>
        {children}
        {foot}
      </div>
    );
  }
  // The hint stays outside the <label> so the control's accessible name is just the label.
  return (
    <div className="field">
      <label style={{ display: 'contents' }}>
        <span>{label}</span>
        {children}
      </label>
      {foot}
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: readonly { value: T; label: ReactNode }[];
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function ChipSelect<T extends string>({
  options,
  value,
  onChange,
  max,
  label,
}: {
  options: readonly T[];
  value: readonly T[];
  onChange: (value: T[]) => void;
  max?: number;
  label: string;
}) {
  return (
    <div className="chips" role="group" aria-label={label}>
      {options.map((o) => {
        const on = value.includes(o);
        return (
          <button
            key={o}
            type="button"
            className="chip"
            aria-pressed={on}
            disabled={!on && max !== undefined && value.length >= max}
            onClick={() => onChange(on ? value.filter((v) => v !== o) : [...value, o])}
          >
            {on && <Icon name="check" size={13} />}
            {o}
          </button>
        );
      })}
    </div>
  );
}

export function Tabs<T extends string>({
  value,
  tabs,
  onChange,
}: {
  value: T;
  tabs: readonly { value: T; label: ReactNode }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button
          key={t.value}
          type="button"
          role="tab"
          aria-selected={t.value === value}
          onClick={() => onChange(t.value)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

// ---- modal -----------------------------------------------------------------------------------

export function Modal({
  title,
  onClose,
  children,
  footer,
  wide = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('input, select, textarea, button:not(.modal-close)');
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'Tab' && ref.current) {
        const focusable = [
          ...ref.current.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href]'),
        ].filter((el) => !el.hasAttribute('disabled'));
        if (focusable.length === 0) return;
        const firstEl = focusable[0]!;
        const lastEl = focusable[focusable.length - 1]!;
        if (e.shiftKey && document.activeElement === firstEl) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && document.activeElement === lastEl) {
          e.preventDefault();
          firstEl.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus();
    };
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        className={`modal ${wide ? 'wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="row between" style={{ marginBottom: 14, flexWrap: 'nowrap' }}>
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="icon-btn plain modal-close" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        {children}
        {footer !== undefined && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Confirm({
  title,
  children,
  confirmLabel,
  danger = false,
  pending = false,
  error,
  onConfirm,
  onClose,
}: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  pending?: boolean;
  error?: unknown;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'danger' : 'primary'}`}
            disabled={pending}
            onClick={onConfirm}
          >
            {pending && <span className="spinner" />}
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        <div className="text-2">{children}</div>
        <ErrorState error={error} />
      </div>
    </Modal>
  );
}

// ---- code ------------------------------------------------------------------------------------

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn sm copy"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      <Icon name={copied ? 'check' : 'copy'} size={14} />
      {copied ? 'Copied' : label}
    </button>
  );
}

// Renders text as text (React escapes it). Never used with dangerouslySetInnerHTML.
export function CodeBlock({ children, copy = true }: { children: string; copy?: boolean }) {
  return (
    <pre className="code-block">
      {copy && <CopyButton text={children} />}
      <code>{children}</code>
    </pre>
  );
}

export function Json({ value }: { value: unknown }) {
  return <CodeBlock>{JSON.stringify(value, null, 2)}</CodeBlock>;
}

// ---- toasts ----------------------------------------------------------------------------------

interface Toast {
  readonly id: number;
  readonly tone: 'good' | 'bad';
  readonly text: string;
}

const ToastContext = createContext<(text: string, tone?: 'good' | 'bad') => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone: 'good' | 'bad' = 'good') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, tone, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3500);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            <Icon name={t.tone === 'good' ? 'circleCheck' : 'circleX'} />
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

export function Meter({ value, max }: { value: number; max: number | null }) {
  if (max === null || max === 0) return <div className="meter" />;
  const ratio = Math.min(1, value / max);
  return (
    <div
      className={`meter ${ratio >= 0.9 ? 'bad' : ratio >= 0.7 ? 'warn' : ''}`}
      role="meter"
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
    >
      <span style={{ width: `${ratio * 100}%` }} />
    </div>
  );
}
