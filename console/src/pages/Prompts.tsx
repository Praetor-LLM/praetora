import { Fragment, type ReactNode, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { endpoints } from '../api/endpoints';
import {
  type ChatMessage,
  PROMPT_NAME_PATTERN,
  type PromptVariable,
  type PromptVersion,
  type PromptVersionInput,
  VARIABLE_NAME_PATTERN,
} from '../api/types';
import { Page } from '../layout/Shell';
import { dateTime, num, relative } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useProductPath, useSession } from '../session';
import { Icon } from '../ui/Icon';
import {
  Badge,
  Callout,
  Card,
  Confirm,
  Empty,
  ErrorState,
  Field,
  Json,
  Loading,
  Modal,
  NeedsScope,
  StatusBadge,
  useToast,
} from '../ui/primitives';

const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]{0,63})\s*\}\}/g;

// Highlights {{variables}} by splitting text; never builds HTML.
function Highlighted({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(PLACEHOLDER)) {
    parts.push(text.slice(last, m.index));
    parts.push(
      <span key={m.index} className="var-token">
        {m[0]}
      </span>,
    );
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts.map((p, i) => (typeof p === 'string' ? <Fragment key={`t${i}`}>{p}</Fragment> : p))}</>;
}

export function templateProblems(messages: readonly ChatMessage[], variables: readonly PromptVariable[]): string[] {
  const problems: string[] = [];
  const declared = new Set<string>();
  variables.forEach((v, i) => {
    if (!VARIABLE_NAME_PATTERN.test(v.name))
      problems.push(`Variable ${i + 1}: lowercase letters, digits or underscores`);
    if (declared.has(v.name)) problems.push(`Variable ${v.name} is declared twice`);
    declared.add(v.name);
  });
  messages.forEach((m, i) => {
    for (const match of m.content.matchAll(PLACEHOLDER)) {
      if (!declared.has(match[1]!)) problems.push(`Message ${i + 1} uses undeclared {{${match[1]}}}`);
    }
  });
  return problems;
}

export function Prompts() {
  const { api, can } = useSession();
  const path = useProductPath();
  const toast = useToast();
  const list = useLoad(async () => (await endpoints.prompts(api)).prompts, [api]);
  const [selected, setSelected] = useState<{ name: string; version: number } | null>(null);
  const [creating, setCreating] = useState<PromptVersion | 'new' | null>(null);
  const [confirm, setConfirm] = useState<{ action: 'activate' | 'retire'; v: PromptVersion } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);

  const groups = useMemo(() => {
    const map = new Map<string, PromptVersion[]>();
    for (const p of list.data ?? []) map.set(p.name, [...(map.get(p.name) ?? []), p]);
    return [...map.entries()].map(([name, versions]) => ({
      name,
      versions: versions.sort((a, b) => b.version - a.version),
    }));
  }, [list.data]);

  const current =
    (selected && list.data?.find((p) => p.name === selected.name && p.version === selected.version)) ??
    groups[0]?.versions[0];
  const versions = groups.find((g) => g.name === current?.name)?.versions ?? [];

  if (!can('prompts:read')) {
    return (
      <Page title="Prompts">
        <Card>
          <NeedsScope scopes={['prompts:read']} />
        </Card>
      </Page>
    );
  }

  const transition = async () => {
    if (!confirm) return;
    setPending(true);
    setError(undefined);
    try {
      const fn = confirm.action === 'activate' ? endpoints.activatePrompt : endpoints.retirePrompt;
      await fn(api, confirm.v.name, confirm.v.version);
      toast(`Version ${confirm.v.version} ${confirm.action === 'activate' ? 'activated' : 'retired'}`);
      setConfirm(null);
      list.reload();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Page
      title="Prompts"
      subtitle="Immutable, versioned templates. Requests pin a name and version; only active versions render."
      actions={
        can('prompts:manage') && (
          <button type="button" className="btn primary" onClick={() => setCreating('new')}>
            <Icon name="plus" size={16} /> New prompt
          </button>
        )
      }
    >
      <ErrorState error={list.error} onRetry={list.reload} />
      {list.loading ? (
        <Card>
          <Loading />
        </Card>
      ) : groups.length === 0 ? (
        <Card>
          <Empty icon="file" title="No prompts at this level">
            Prompts belong to the product or a customer. Customers also see the product's prompts when invoking.
          </Empty>
        </Card>
      ) : (
        <div className="grid g-1-2">
          <Card title="Library" hint={`${groups.length} prompt(s)`}>
            <div className="list">
              {groups.map((g) => {
                const active = g.versions.filter((v) => v.status === 'active');
                return (
                  <button
                    key={g.name}
                    type="button"
                    className="list-item"
                    style={current?.name === g.name ? { borderColor: 'var(--accent)' } : undefined}
                    onClick={() => setSelected({ name: g.name, version: g.versions[0]!.version })}
                  >
                    <span className="li-icon">
                      <Icon name="file" size={16} />
                    </span>
                    <span className="li-text">
                      <span className="li-title mono">{g.name}</span>
                      <span className="li-sub">
                        {g.versions.length} version(s) · active{' '}
                        {active.map((a) => `v${a.version}`).join(', ') || 'none'}
                      </span>
                    </span>
                    <Icon name="chevronRight" size={14} />
                  </button>
                );
              })}
            </div>
          </Card>

          {current && (
            <div className="stack">
              <Card
                title={
                  <span className="row" style={{ gap: 10 }}>
                    <span className="mono">{current.name}</span>
                    <Badge>v{current.version}</Badge>
                    <StatusBadge status={current.status} />
                  </span>
                }
                hint={current.description ?? undefined}
                actions={
                  <>
                    {current.status === 'active' && can('ai:invoke') && (
                      <Link
                        className="btn sm"
                        to={path(`playground?prompt=${encodeURIComponent(current.name)}&version=${current.version}`)}
                      >
                        <Icon name="play" size={13} /> Try
                      </Link>
                    )}
                    {can('prompts:manage') && (
                      <>
                        <button type="button" className="btn sm" onClick={() => setCreating(current)}>
                          New version
                        </button>
                        {current.status === 'draft' && (
                          <button
                            type="button"
                            className="btn sm primary"
                            onClick={() => setConfirm({ action: 'activate', v: current })}
                          >
                            Activate
                          </button>
                        )}
                        {current.status !== 'retired' && (
                          <button
                            type="button"
                            className="btn sm danger"
                            onClick={() => setConfirm({ action: 'retire', v: current })}
                          >
                            Retire
                          </button>
                        )}
                      </>
                    )}
                  </>
                }
              >
                <div className="stack" style={{ gap: 12 }}>
                  {current.messages.map((m, i) => (
                    <div key={i}>
                      <div className="small muted" style={{ marginBottom: 4 }}>
                        {m.role}
                      </div>
                      <pre className="code-block" style={{ margin: 0 }}>
                        <Highlighted text={m.content} />
                      </pre>
                    </div>
                  ))}
                  {current.variables.length > 0 && (
                    <div className="table-wrap">
                      <table className="table">
                        <thead>
                          <tr>
                            <th>Variable</th>
                            <th>Required</th>
                            <th className="num">Max length</th>
                            <th>Description</th>
                          </tr>
                        </thead>
                        <tbody>
                          {current.variables.map((v) => (
                            <tr key={v.name}>
                              <td className="mono">{v.name}</td>
                              <td>{v.required ? 'yes' : 'no'}</td>
                              <td className="num">{num(v.maxLength)}</td>
                              <td className="text-2">{v.description ?? '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {current.outputSchema && (
                    <div>
                      <div className="small muted" style={{ marginBottom: 4 }}>
                        Output schema (validated server-side, fails closed)
                      </div>
                      <Json value={current.outputSchema} />
                    </div>
                  )}
                  <dl className="kv small">
                    <dt>Capability</dt>
                    <dd>{current.capability}</dd>
                    <dt>Content hash</dt>
                    <dd className="mono">{current.contentHash}</dd>
                    <dt>Owner</dt>
                    <dd>{current.customerTenantId ? `customer ${current.customerTenantId}` : 'product'}</dd>
                    <dt>Created</dt>
                    <dd>{dateTime(current.createdAt)}</dd>
                    <dt>Activated</dt>
                    <dd>{dateTime(current.activatedAt)}</dd>
                    <dt>Retired</dt>
                    <dd>{dateTime(current.retiredAt)}</dd>
                  </dl>
                </div>
              </Card>
              <Card title="Version history">
                <div className="list">
                  {versions.map((v) => (
                    <button
                      key={v.version}
                      type="button"
                      className="list-item"
                      style={v.version === current.version ? { borderColor: 'var(--accent)' } : undefined}
                      onClick={() => setSelected({ name: v.name, version: v.version })}
                    >
                      <span className="li-icon">v{v.version}</span>
                      <span className="li-text">
                        <span className="li-title">{v.description ?? `Version ${v.version}`}</span>
                        <span className="li-sub">created {relative(v.createdAt)}</span>
                      </span>
                      <StatusBadge status={v.status} />
                    </button>
                  ))}
                </div>
              </Card>
            </div>
          )}
        </div>
      )}
      {creating && (
        <PromptEditor
          base={creating === 'new' ? null : creating}
          onClose={() => setCreating(null)}
          onCreated={(v) => {
            setCreating(null);
            toast(`Created ${v.name} v${v.version}`);
            list.reload();
            setSelected({ name: v.name, version: v.version });
          }}
        />
      )}
      {confirm && (
        <Confirm
          title={confirm.action === 'activate' ? 'Activate this version?' : 'Retire this version?'}
          confirmLabel={confirm.action === 'activate' ? 'Activate' : 'Retire'}
          danger={confirm.action === 'retire'}
          pending={pending}
          error={error}
          onClose={() => setConfirm(null)}
          onConfirm={() => void transition()}
        >
          {confirm.action === 'activate'
            ? 'Requests that pin this version will start rendering it. Versions are immutable, so the content cannot change later.'
            : 'Requests that pin this version will be rejected. Retiring cannot be undone; create a new version instead.'}
        </Confirm>
      )}
    </Page>
  );
}

function PromptEditor({
  base,
  onClose,
  onCreated,
}: {
  base: PromptVersion | null;
  onClose: () => void;
  onCreated: (v: PromptVersion) => void;
}) {
  const { api } = useSession();
  const [name, setName] = useState(base?.name ?? '');
  const [description, setDescription] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>(
    base ? [...base.messages] : [{ role: 'user', content: 'Summarize: {{text}}' }],
  );
  const [variables, setVariables] = useState<PromptVariable[]>(
    base ? [...base.variables] : [{ name: 'text', required: true, maxLength: 10000 }],
  );
  const [schemaText, setSchemaText] = useState(base?.outputSchema ? JSON.stringify(base.outputSchema, null, 2) : '');
  const [activate, setActivate] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);

  let schema: Record<string, unknown> | undefined;
  let schemaError: string | undefined;
  if (schemaText.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(schemaText);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) schemaError = 'Must be a JSON object';
      else schema = parsed as Record<string, unknown>;
    } catch {
      schemaError = 'Invalid JSON';
    }
  }
  const nameError =
    name !== '' && !PROMPT_NAME_PATTERN.test(name) ? 'Lowercase letters, digits, ".", "_" or "-"' : undefined;
  const problems = templateProblems(messages, variables);
  const valid = name !== '' && !nameError && !schemaError && problems.length === 0 && messages.length > 0;

  const save = async () => {
    const body: PromptVersionInput = {
      name,
      capability: 'text.generate',
      ...(description.trim() !== '' && { description: description.trim() }),
      messages,
      variables: variables.map((v) => ({
        name: v.name,
        required: v.required,
        maxLength: v.maxLength,
        ...(v.description ? { description: v.description } : {}),
      })),
      ...(schema && { outputSchema: schema }),
      activate,
    };
    setPending(true);
    setError(undefined);
    try {
      onCreated(await endpoints.createPrompt(api, body));
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      wide
      title={base ? `New version of ${base.name}` : 'New prompt'}
      onClose={onClose}
      footer={
        <>
          <label className="check" style={{ marginRight: 'auto' }}>
            <input type="checkbox" checked={activate} onChange={(e) => setActivate(e.target.checked)} />
            Activate immediately
          </label>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={!valid || pending} onClick={() => void save()}>
            {pending && <span className="spinner" />}
            Create version
          </button>
        </>
      }
    >
      <div className="stack">
        <Callout>Published versions are immutable. Each save creates the next version number.</Callout>
        <div className="form-grid">
          <Field label="Name" error={nameError}>
            <input
              className="input mono"
              value={name}
              disabled={base !== null}
              onChange={(e) => setName(e.target.value.trim())}
            />
          </Field>
          <Field label="Capability">
            <input className="input" value="text.generate" disabled />
          </Field>
        </div>
        <Field label="Description (optional)">
          <input
            className="input"
            value={description}
            maxLength={1000}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <div className="stack" style={{ gap: 10 }}>
          <div className="strong">Messages</div>
          {messages.map((m, i) => (
            <div key={i} className="stack" style={{ gap: 6 }}>
              <div className="row between">
                <select
                  className="select"
                  style={{ width: 140, height: 32 }}
                  aria-label={`Message ${i + 1} role`}
                  value={m.role}
                  onChange={(e) =>
                    setMessages((l) =>
                      l.map((x, j) => (j === i ? { ...x, role: e.target.value as ChatMessage['role'] } : x)),
                    )
                  }
                >
                  <option value="system">system</option>
                  <option value="user">user</option>
                  <option value="assistant">assistant</option>
                </select>
                <button
                  type="button"
                  className="icon-btn plain"
                  aria-label={`Remove message ${i + 1}`}
                  onClick={() => setMessages((l) => l.filter((_, j) => j !== i))}
                >
                  <Icon name="trash" size={15} />
                </button>
              </div>
              <textarea
                className="textarea code"
                rows={3}
                aria-label={`Message ${i + 1} content`}
                value={m.content}
                onChange={(e) => setMessages((l) => l.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)))}
              />
            </div>
          ))}
          <button
            type="button"
            className="btn sm"
            style={{ alignSelf: 'flex-start' }}
            onClick={() => setMessages((l) => [...l, { role: 'user', content: '' }])}
          >
            <Icon name="plus" size={14} /> Add message
          </button>
        </div>
        <div className="stack" style={{ gap: 10 }}>
          <div className="strong">Variables</div>
          {variables.map((v, i) => (
            <div key={i} className="row" style={{ alignItems: 'flex-end' }}>
              <Field label="Name">
                <input
                  className="input mono"
                  value={v.name}
                  onChange={(e) =>
                    setVariables((l) => l.map((x, j) => (j === i ? { ...x, name: e.target.value.trim() } : x)))
                  }
                />
              </Field>
              <Field label="Max length">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={200000}
                  style={{ width: 120 }}
                  value={v.maxLength}
                  onChange={(e) =>
                    setVariables((l) =>
                      l.map((x, j) => (j === i ? { ...x, maxLength: Number(e.target.value) || 1 } : x)),
                    )
                  }
                />
              </Field>
              <div className="grow">
                <Field label="Description">
                  <input
                    className="input"
                    value={v.description ?? ''}
                    maxLength={500}
                    onChange={(e) =>
                      setVariables((l) => l.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))
                    }
                  />
                </Field>
              </div>
              <label className="check" style={{ height: 40 }}>
                <input
                  type="checkbox"
                  checked={v.required}
                  onChange={(e) =>
                    setVariables((l) => l.map((x, j) => (j === i ? { ...x, required: e.target.checked } : x)))
                  }
                />
                Required
              </label>
              <button
                type="button"
                className="icon-btn plain"
                style={{ marginBottom: 5 }}
                aria-label={`Remove variable ${i + 1}`}
                onClick={() => setVariables((l) => l.filter((_, j) => j !== i))}
              >
                <Icon name="trash" size={15} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="btn sm"
            style={{ alignSelf: 'flex-start' }}
            onClick={() => setVariables((l) => [...l, { name: '', required: true, maxLength: 10000 }])}
          >
            <Icon name="plus" size={14} /> Add variable
          </button>
        </div>
        <Field
          label="Output JSON schema (optional)"
          hint="Turns on structured output for this version."
          error={schemaError}
        >
          <textarea
            className="textarea code"
            rows={5}
            value={schemaText}
            onChange={(e) => setSchemaText(e.target.value)}
          />
        </Field>
        {problems.length > 0 && (
          <Callout tone="warn">
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </Callout>
        )}
        <ErrorState error={error} />
      </div>
    </Modal>
  );
}
