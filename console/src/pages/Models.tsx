import { useState } from 'react';
import { endpoints } from '../api/endpoints';
import {
  BYOK_PROVIDERS,
  type ByokProvider,
  type CredentialFallback,
  type CustomPattern,
  CUSTOM_PATTERN_NAME,
  DEFAULT_REDACTION_ENTITIES,
  DEFAULT_REDACTION_POLICY,
  type ModelPolicy,
  type ModelPolicyView,
  type ModelSummary,
  REDACTION_DOCUMENT_MODES,
  REDACTION_ENTITY_TYPES,
  REDACTION_POLICY_MODES,
  type RedactionDocumentMode,
  type RedactionEntityType,
  type RedactionLanguage,
  type RedactionPolicy,
  type RedactionPolicyMode,
} from '../api/types';
import { PROVIDER_NAMES } from './Credentials';
import { Page } from '../layout/Shell';
import { dateTime } from '../lib/format';
import { type Loaded, useLoad } from '../lib/useLoad';
import { useSession } from '../session';
import { Icon } from '../ui/Icon';
import {
  Badge,
  Callout,
  Card,
  ChipSelect,
  ErrorState,
  Field,
  Loading,
  Modal,
  NeedsScope,
  Segmented,
  StatusBadge,
  Tabs,
  useToast,
} from '../ui/primitives';

const ROUTABLE = ['chat', 'embeddings'] as const;

export function Models() {
  const { api, can, context } = useSession();
  const [tab, setTab] = useState<'catalog' | 'policy' | 'protection' | 'capabilities'>('catalog');
  const models = useLoad(async () => endpoints.models(api), [api]);
  const policy = useLoad(async () => endpoints.modelPolicy(api), [api]);
  const capabilities = useLoad(
    async () => (can('ai:invoke') ? (await endpoints.capabilities(api)).capabilities : null),
    [api],
  );
  const [editing, setEditing] = useState(false);
  const [editingProtection, setEditingProtection] = useState(false);

  if (!can('models:read')) {
    return (
      <Page title="Models & policy">
        <Card>
          <NeedsScope scopes={['models:read']} />
        </Card>
      </Page>
    );
  }

  return (
    <Page
      title="Models & policy"
      subtitle={
        <>
          The platform catalog, filtered by the product and customer model policies. Catalog version{' '}
          <span className="mono">{models.data?.catalogVersion ?? '…'}</span>.
        </>
      }
      actions={
        can('models:manage') && (
          <button type="button" className="btn primary" onClick={() => setEditing(true)} disabled={!policy.data}>
            <Icon name="cube" size={16} /> Edit {context.customerTenantId ? 'customer' : 'product'} policy
          </button>
        )
      }
    >
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'catalog', label: 'Available models' },
          { value: 'policy', label: 'Model policy' },
          { value: 'protection', label: 'Data protection' },
          { value: 'capabilities', label: 'Capabilities' },
        ]}
      />
      {tab === 'catalog' && (
        <Card flush>
          <ErrorState error={models.error} onRetry={models.reload} />
          {models.loading ? (
            <div style={{ padding: 18 }}>
              <Loading />
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Provider</th>
                    <th>Supports</th>
                    <th>Limits</th>
                    <th>Options</th>
                    <th>Default for</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(models.data?.models ?? []).map((m: ModelSummary) => (
                    <tr key={m.id}>
                      <td className="mono">{m.id}</td>
                      <td>{m.provider}</td>
                      <td>
                        <div className="chips">
                          {m.capabilities.map((c) => (
                            <Badge key={c}>{c}</Badge>
                          ))}
                        </div>
                      </td>
                      <td className="small text-2">
                        {m.limits.embeddingDimensions ? `${m.limits.embeddingDimensions} dims` : '—'}
                      </td>
                      <td className="small text-2">
                        <ModelOptions model={m} />
                      </td>
                      <td>
                        {m.defaultFor.length > 0
                          ? m.defaultFor.map((d) => (
                              <Badge key={d} tone="accent">
                                {d}
                              </Badge>
                            ))
                          : '—'}
                      </td>
                      <td>
                        <StatusBadge status={m.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {tab === 'policy' && <PolicyView loaded={policy} />}
      {tab === 'protection' && (
        <DataProtectionView
          loaded={policy}
          onEdit={can('models:manage') && !context.customerTenantId ? () => setEditingProtection(true) : undefined}
        />
      )}
      {tab === 'capabilities' && (
        <Card title="Capabilities" hint="Versioned, product-agnostic contracts served by POST /v1/ai/invoke.">
          {capabilities.data === null ? (
            <NeedsScope scopes={['ai:invoke']} />
          ) : capabilities.loading ? (
            <Loading />
          ) : (
            <div className="grid g-2">
              {(capabilities.data ?? []).map((c) => (
                <div key={c.id} className="card" style={{ background: 'var(--surface-2)' }}>
                  <div className="row between">
                    <span className="strong mono">{c.id}</span>
                    <StatusBadge status={c.status} />
                  </div>
                  <p className="text-2 small">{c.description}</p>
                  <div className="row small muted">
                    <span>v{c.version}</span>·<span>{c.operation}</span>·
                    <span>{c.supportsStructuredOutput ? 'structured output' : 'no structured output'}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}
      {editingProtection && policy.data && (
        <DataProtectionEditor
          view={policy.data}
          onClose={() => setEditingProtection(false)}
          onSaved={() => {
            setEditingProtection(false);
            policy.reload();
          }}
        />
      )}
      {editing && policy.data && models.data && (
        <PolicyEditor
          view={policy.data}
          catalog={models.data.models}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            policy.reload();
            models.reload();
          }}
        />
      )}
    </Page>
  );
}

function PolicyView({ loaded }: { loaded: Loaded<ModelPolicyView> }) {
  if (loaded.loading) return <Loading />;
  if (!loaded.data) return <ErrorState error={loaded.error} onRetry={loaded.reload} />;
  const v = loaded.data;
  return (
    <div className="grid g-2">
      <Card
        title={`Own policy · ${v.level} level`}
        hint={v.updatedAt ? `Updated ${dateTime(v.updatedAt)}` : 'Not set: inherits'}
      >
        {v.policy === null ? (
          <Callout>
            No policy at this level. Requests use the {v.level === 'customer' ? 'product policy, then the ' : ''}
            platform defaults.
          </Callout>
        ) : (
          <dl className="kv">
            <dt>Allowed models</dt>
            <dd>{v.policy.allowedModels === null ? 'No restriction' : v.policy.allowedModels.join(', ') || 'None'}</dd>
            <dt>Defaults</dt>
            <dd>
              {Object.entries(v.policy.defaultModels)
                .map(([k, m]) => `${k}: ${m}`)
                .join(' · ') || '—'}
            </dd>
            <dt>Fallbacks</dt>
            <dd>
              {Object.entries(v.policy.fallbackModels)
                .map(([k, list]) => `${k}: ${list.join(' → ')}`)
                .join(' · ') || '—'}
            </dd>
            <dt>Credential fallback</dt>
            <dd>
              {v.policy.credentialFallback ?? 'inherit'}
              {v.policy.fallbackProviders && ` (${providerList(v.policy.fallbackProviders)})`}
            </dd>
          </dl>
        )}
      </Card>
      <Card title="Effective policy" hint="What requests in this context actually get.">
        <dl className="kv">
          <dt>Allowed</dt>
          <dd>
            <div className="chips">
              {v.effective.allowedModels.map((m) => (
                <Badge key={m}>{m}</Badge>
              ))}
            </div>
          </dd>
          {ROUTABLE.map((cap) => (
            <div key={cap} style={{ display: 'contents' }}>
              <dt>Default {cap}</dt>
              <dd>
                {v.effective.defaults[cap] ? (
                  <>
                    <span className="mono">{v.effective.defaults[cap].modelId}</span>{' '}
                    <span className="muted small">from {v.effective.defaults[cap].source}</span>
                  </>
                ) : (
                  '—'
                )}
              </dd>
            </div>
          ))}
          <dt>Fallbacks</dt>
          <dd>
            {Object.entries(v.effective.fallbacks)
              .map(([k, list]) => `${k}: ${list.join(' → ') || 'none'}`)
              .join(' · ') || '—'}
          </dd>
          <dt>Credential fallback</dt>
          <dd>
            {v.effective.credentialFallback}
            {v.effective.credentialFallback === 'product' && ` (${providerList(v.effective.fallbackProviders)})`}
          </dd>
        </dl>
      </Card>
    </div>
  );
}

const providerList = (providers: readonly string[]) =>
  providers.map((p) => PROVIDER_NAMES[p] ?? p).join(', ') || 'no providers';

function PolicyEditor({
  view,
  catalog,
  onClose,
  onSaved,
}: {
  view: ModelPolicyView;
  catalog: readonly ModelSummary[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { api } = useSession();
  const toast = useToast();
  const p = view.policy;
  // The catalog shown here is already narrowed by the parent level; a customer can only narrow.
  const choices = catalog.map((m) => m.id);
  const [restrict, setRestrict] = useState(p?.allowedModels != null);
  const [allowed, setAllowed] = useState<string[]>([...(p?.allowedModels ?? choices)]);
  const [defaults, setDefaults] = useState<Record<string, string>>({ ...(p?.defaultModels ?? {}) });
  const [fallbacks, setFallbacks] = useState<Record<string, string[]>>(
    Object.fromEntries(Object.entries(p?.fallbackModels ?? {}).map(([k, v]) => [k, [...v]])),
  );
  const [credentialFallback, setCredentialFallback] = useState<CredentialFallback | 'inherit'>(
    p?.credentialFallback ?? 'inherit',
  );
  const [shared, setShared] = useState<readonly ByokProvider[] | null>(p?.fallbackProviders ?? null);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);

  const pool = restrict ? allowed : choices;
  const supports = (id: string, cap: string) => catalog.find((m) => m.id === id)?.capabilities.includes(cap) ?? false;

  const save = async () => {
    const body: ModelPolicy = {
      allowedModels: restrict ? allowed : null,
      defaultModels: Object.fromEntries(Object.entries(defaults).filter(([, v]) => v !== '')),
      fallbackModels: Object.fromEntries(Object.entries(fallbacks).filter(([, v]) => v.length > 0)),
      credentialFallback: credentialFallback === 'inherit' ? null : credentialFallback,
      fallbackProviders: shared,
      // Edited on the Data protection tab; a PUT replaces the whole policy, so keep them.
      personalDataMode: p?.personalDataMode ?? false,
      redaction: p?.redaction ?? DEFAULT_REDACTION_POLICY,
    };
    setPending(true);
    setError(undefined);
    try {
      await endpoints.putModelPolicy(api, body);
      toast('Model policy saved');
      onSaved();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      wide
      title={`Edit ${view.level} model policy`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={pending} onClick={() => void save()}>
            {pending && <span className="spinner" />}
            Save policy
          </button>
        </>
      }
    >
      <div className="stack">
        {view.level === 'customer' && (
          <Callout>
            A customer policy can only narrow what the product allows (ADR 0016). Models outside the product policy are
            not offered here.
          </Callout>
        )}
        <div className="stack" style={{ gap: 8 }}>
          <label className="check">
            <input type="checkbox" checked={restrict} onChange={(e) => setRestrict(e.target.checked)} />
            Restrict to an allowlist of models
          </label>
          {restrict && (
            <div className="chips" role="group" aria-label="Allowed models">
              {choices.map((id) => {
                const on = allowed.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    className="chip mono"
                    aria-pressed={on}
                    onClick={() => setAllowed((a) => (on ? a.filter((x) => x !== id) : [...a, id]))}
                  >
                    {on && <Icon name="check" size={13} />}
                    {id}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <div className="grid g-2">
          {ROUTABLE.map((cap) => (
            <div key={cap} className="stack" style={{ gap: 10 }}>
              <Field label={`Default ${cap} model`}>
                <select
                  className="select"
                  value={defaults[cap] ?? ''}
                  onChange={(e) => setDefaults((d) => ({ ...d, [cap]: e.target.value }))}
                >
                  <option value="">Inherit</option>
                  {pool
                    .filter((id) => supports(id, cap))
                    .map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                </select>
              </Field>
              <Field label={`${cap} fallbacks`} hint="Tried in order when no model is requested (max 5)." group>
                <div className="chips">
                  {pool
                    .filter((id) => supports(id, cap))
                    .map((id) => {
                      const list = fallbacks[cap] ?? [];
                      const idx = list.indexOf(id);
                      return (
                        <button
                          key={id}
                          type="button"
                          className="chip mono"
                          aria-pressed={idx >= 0}
                          disabled={idx < 0 && list.length >= 5}
                          onClick={() =>
                            setFallbacks((f) => ({
                              ...f,
                              [cap]: idx >= 0 ? list.filter((x) => x !== id) : [...list, id],
                            }))
                          }
                        >
                          {idx >= 0 && <b>{idx + 1}</b>}
                          {id}
                        </button>
                      );
                    })}
                </div>
              </Field>
            </div>
          ))}
        </div>
        <Field
          label="Credential fallback"
          hint="Whether a customer without its own provider key may use the product's key."
        >
          <select
            className="select"
            value={credentialFallback}
            onChange={(e) => setCredentialFallback(e.target.value as CredentialFallback | 'inherit')}
          >
            <option value="inherit">Inherit</option>
            <option value="none">None: customers use only their own credentials</option>
            <option value="product">Product: fall back to the product's credential</option>
          </select>
        </Field>
        {view.level === 'product' && credentialFallback === 'product' && (
          <Field
            label="Shared providers"
            hint="Customers without their own key use the product's key, at the product's cost, for the selected providers only."
            group
          >
            <div className="chips">
              {BYOK_PROVIDERS.map((id) => {
                const selected = shared ?? BYOK_PROVIDERS;
                const on = selected.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    className="chip"
                    aria-pressed={on}
                    onClick={() => {
                      const next = on ? selected.filter((x) => x !== id) : [...selected, id];
                      setShared(next.length === BYOK_PROVIDERS.length ? null : next);
                    }}
                  >
                    {PROVIDER_NAMES[id]}
                  </button>
                );
              })}
            </div>
          </Field>
        )}
        <ErrorState error={error} />
      </div>
    </Modal>
  );
}

// Request options the model rejects or accepts beyond the basics.
function ModelOptions({ model }: { model: ModelSummary }) {
  const notes: string[] = [];
  if (model.reasoningEfforts.length > 0) notes.push(`reasoning: ${model.reasoningEfforts.join(', ')}`);
  if (model.unsupportedParameters.length > 0) notes.push(`no ${model.unsupportedParameters.join(', ')}`);
  if (model.zeroRetentionExcluded !== null) notes.push('not for personal data');
  return notes.length === 0 ? <>—</> : <>{notes.join(' · ')}</>;
}

function policyBase(view: ModelPolicyView): ModelPolicy {
  return (
    view.policy ?? {
      allowedModels: null,
      defaultModels: {},
      fallbackModels: {},
      credentialFallback: null,
      fallbackProviders: null,
      personalDataMode: false,
      redaction: DEFAULT_REDACTION_POLICY,
    }
  );
}

const MODE_TEXT: Record<RedactionPolicyMode, string> = {
  off: 'Off: requests cannot ask for redaction.',
  allowed: 'Allowed: a request turns redaction on with its redaction option.',
  required: 'Required: every chat request is redacted, and requests cannot narrow or turn it off.',
};

const DOCUMENT_MODE_TEXT: Record<RedactionDocumentMode, string> = {
  text: 'text: only the redacted OCR text reaches the model',
  image: 'image: pages with black boxes over detected text',
};

function DataProtectionView({ loaded, onEdit }: { loaded: Loaded<ModelPolicyView>; onEdit: (() => void) | undefined }) {
  if (loaded.loading) return <Loading />;
  if (!loaded.data) return <ErrorState error={loaded.error} onRetry={loaded.reload} />;
  const v = loaded.data;
  const r = v.effective.redaction;
  return (
    <div className="stack">
      {v.level === 'customer' && (
        <Callout>
          Personal data mode and PII redaction are set on the product policy only; customers inherit them. Switch to the
          product context to change them.
        </Callout>
      )}
      <div className="grid g-2">
        <Card
          title="Personal data"
          hint="ADR 0027"
          actions={
            onEdit && (
              <button type="button" className="btn sm" onClick={onEdit}>
                Edit
              </button>
            )
          }
        >
          <dl className="kv">
            <dt>Personal data mode</dt>
            <dd>{v.effective.personalDataMode ? <Badge tone="good">Enabled</Badge> : <Badge>Off</Badge>}</dd>
          </dl>
          <p className="text-2 small">
            {v.effective.personalDataMode
              ? 'Requests may be marked "contains personal data". They run only on models whose provider credential has a zero data retention attestation (Credentials page).'
              : 'Requests marked "contains personal data" are refused.'}
          </p>
        </Card>
        <Card title="PII redaction" hint="ADR 0029: detected PII is replaced by placeholders before the model">
          <dl className="kv">
            <dt>Mode</dt>
            <dd>
              <Badge tone={r.mode === 'off' ? '' : r.mode === 'required' ? 'warn' : 'good'}>{r.mode}</Badge>
            </dd>
            <dt>Entity types</dt>
            <dd>
              {r.entities === null ? (
                <span className="text-2">Default set ({DEFAULT_REDACTION_ENTITIES.length} types)</span>
              ) : (
                <div className="chips">
                  {r.entities.map((e) => (
                    <Badge key={e}>{e}</Badge>
                  ))}
                </div>
              )}
            </dd>
            <dt>Language</dt>
            <dd>{r.language === 'de' ? 'German (de)' : 'English (en)'}</dd>
            <dt>Images and PDFs</dt>
            <dd>{r.documentModes.map((m, i) => `${m}${i === 0 ? ' (default)' : ''}`).join(', ')}</dd>
            <dt>Custom patterns</dt>
            <dd>
              {r.customPatterns.length === 0
                ? '—'
                : r.customPatterns.map((c) => (
                    <div key={c.name} className="small">
                      <span className="mono">CUSTOM_{c.name}</span> <span className="muted">score {c.score}</span>
                    </div>
                  ))}
            </dd>
          </dl>
        </Card>
      </div>
    </div>
  );
}

function DataProtectionEditor({
  view,
  onClose,
  onSaved,
}: {
  view: ModelPolicyView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { api } = useSession();
  const toast = useToast();
  const base = policyBase(view);
  const r = base.redaction;
  const [personal, setPersonal] = useState(base.personalDataMode);
  const [mode, setMode] = useState<RedactionPolicyMode>(r.mode);
  const [customEntities, setCustomEntities] = useState(r.entities !== null);
  const [entities, setEntities] = useState<RedactionEntityType[]>([...(r.entities ?? DEFAULT_REDACTION_ENTITIES)]);
  const [language, setLanguage] = useState<RedactionLanguage>(r.language);
  const [documentModes, setDocumentModes] = useState<RedactionDocumentMode[]>([...r.documentModes]);
  const [patterns, setPatterns] = useState<(CustomPattern & { key: number })[]>(
    r.customPatterns.map((c, key) => ({ ...c, key })),
  );
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);

  const patternProblems = patterns.map((c) => {
    if (!CUSTOM_PATTERN_NAME.test(c.name)) return 'Name: upper case letters, digits and _, starting with a letter';
    if (patterns.filter((x) => x.name === c.name).length > 1) return 'Names must be unique';
    try {
      new RegExp(c.pattern, 'u');
    } catch {
      return 'Not a valid regular expression';
    }
    if (c.pattern === '') return 'Pattern is required';
    if (!(c.score >= 0 && c.score <= 1)) return 'Score must be between 0 and 1';
    return undefined;
  });
  const invalid =
    patternProblems.some((p) => p !== undefined) ||
    documentModes.length === 0 ||
    (customEntities && entities.length === 0);

  const save = async () => {
    const redaction: RedactionPolicy = {
      mode,
      entities: customEntities ? entities : null,
      language,
      documentModes,
      customPatterns: patterns.map(({ name, pattern, score }) => ({ name, pattern, score })),
    };
    setPending(true);
    setError(undefined);
    try {
      await endpoints.putModelPolicy(api, { ...base, personalDataMode: personal, redaction });
      toast('Data protection settings saved');
      onSaved();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      wide
      title="Edit data protection"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={pending || invalid} onClick={() => void save()}>
            {pending && <span className="spinner" />}
            Save settings
          </button>
        </>
      }
    >
      <div className="stack">
        <Field
          label="Personal data mode"
          hint="Lets requests be marked as containing personal data. They then run only on providers with a zero data retention attestation."
          group
        >
          <label className="check">
            <input type="checkbox" checked={personal} onChange={(e) => setPersonal(e.target.checked)} />
            Accept requests that contain personal data
          </label>
        </Field>
        <Field label="PII redaction" hint={MODE_TEXT[mode]} group>
          <Segmented
            label="Redaction mode"
            value={mode}
            onChange={setMode}
            options={REDACTION_POLICY_MODES.map((m) => ({ value: m, label: m }))}
          />
        </Field>
        {mode !== 'off' && (
          <>
            <Field
              label="Entity types"
              hint="Organisations, dates and URLs are left out of the default set: they are usually what the task is about."
              group
            >
              <label className="check">
                <input type="checkbox" checked={customEntities} onChange={(e) => setCustomEntities(e.target.checked)} />
                Choose the entity types (otherwise the default set)
              </label>
              {customEntities && (
                <ChipSelect
                  label="Entity types"
                  options={REDACTION_ENTITY_TYPES}
                  value={entities}
                  onChange={setEntities}
                />
              )}
            </Field>
            <div className="grid g-2">
              <Field label="Language" hint="Used to detect names and places." group>
                <Segmented
                  label="Language"
                  value={language}
                  onChange={setLanguage}
                  options={[
                    { value: 'en', label: 'English' },
                    { value: 'de', label: 'German' },
                  ]}
                />
              </Field>
              <Field
                label="Images and PDFs"
                hint={documentModes.length === 0 ? 'Choose at least one.' : 'The first one chosen is the default.'}
                group
              >
                <ChipSelect
                  label="Document modes"
                  options={REDACTION_DOCUMENT_MODES}
                  value={documentModes}
                  onChange={setDocumentModes}
                />
                <small className="text-2">{documentModes.map((m) => DOCUMENT_MODE_TEXT[m]).join('; ')}</small>
              </Field>
            </div>
            <Field
              label="Custom patterns"
              hint="Your own identifiers, found by regular expression and counted as CUSTOM_<name>. Up to 20."
              group
            >
              <div className="stack" style={{ gap: 8 }}>
                {patterns.map((c, i) => (
                  <div key={c.key} className="stack" style={{ gap: 4 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <input
                        className="input mono"
                        aria-label={`Pattern ${i + 1} name`}
                        placeholder="APP_REF"
                        value={c.name}
                        onChange={(e) =>
                          setPatterns((l) => l.map((x) => (x.key === c.key ? { ...x, name: e.target.value } : x)))
                        }
                        style={{ width: 160 }}
                      />
                      <input
                        className="input mono"
                        aria-label={`Pattern ${i + 1} expression`}
                        placeholder="APP-\d{6}"
                        value={c.pattern}
                        onChange={(e) =>
                          setPatterns((l) => l.map((x) => (x.key === c.key ? { ...x, pattern: e.target.value } : x)))
                        }
                        style={{ flex: 1 }}
                      />
                      <input
                        className="input"
                        type="number"
                        aria-label={`Pattern ${i + 1} score`}
                        min={0}
                        max={1}
                        step={0.05}
                        value={c.score}
                        onChange={(e) =>
                          setPatterns((l) =>
                            l.map((x) => (x.key === c.key ? { ...x, score: Number(e.target.value) } : x)),
                          )
                        }
                        style={{ width: 80 }}
                      />
                      <button
                        type="button"
                        className="btn ghost sm"
                        aria-label={`Remove pattern ${i + 1}`}
                        onClick={() => setPatterns((l) => l.filter((x) => x.key !== c.key))}
                      >
                        <Icon name="x" size={14} />
                      </button>
                    </div>
                    {patternProblems[i] && <small className="err">{patternProblems[i]}</small>}
                  </div>
                ))}
                <div>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={patterns.length >= 20}
                    onClick={() =>
                      setPatterns((l) => [
                        ...l,
                        { key: Math.max(0, ...l.map((x) => x.key)) + 1, name: '', pattern: '', score: 0.6 },
                      ])
                    }
                  >
                    <Icon name="plus" size={14} /> Add pattern
                  </button>
                </div>
              </div>
            </Field>
          </>
        )}
        <ErrorState error={error} />
      </div>
    </Modal>
  );
}
