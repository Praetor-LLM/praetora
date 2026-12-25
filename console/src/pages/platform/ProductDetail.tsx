import { type FormEvent, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useSignedInAdmin } from '../../admin-session';
import { type AdminGroupBy, type CustomerRow, type KeyRow } from '../../api/admin';
import { GROUP_BY, ID_PATTERN, type PlatformAction, PLATFORM_ACTIONS } from '../../api/types';
import { Page } from '../../layout/Shell';
import { dateTime, num, relative, short, utcDay } from '../../lib/format';
import { ROLE_INFO, ROLE_PRESETS, SCOPE_DESCRIPTIONS } from '../../lib/roles';
import { useLoad } from '../../lib/useLoad';
import { HBars } from '../../ui/charts';
import { Icon } from '../../ui/Icon';
import {
  Badge,
  Callout,
  Card,
  ChipSelect,
  CodeBlock,
  Confirm,
  Empty,
  ErrorState,
  Field,
  Json,
  Loading,
  Modal,
  NeedsAdmin,
  Segmented,
  StatusBadge,
  Tabs,
  useToast,
} from '../../ui/primitives';

type Tab = 'customers' | 'keys' | 'grants' | 'usage' | 'audit';

export function ProductDetail() {
  const { productId = '' } = useParams();
  const { client, run, can } = useSignedInAdmin();
  const toast = useToast();
  const product = useLoad(() => run(() => client.product(productId)), [client, productId]);
  const [tab, setTab] = useState<Tab>('customers');
  const [confirmStatus, setConfirmStatus] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const p = product.data;
  const mine = useLoad(async () => (await run(() => client.myProducts())).products, [client]);
  const canOpen = (mine.data ?? []).some((m) => m.productTenantId === productId);

  const toggleStatus = async () => {
    if (!p) return;
    setPending(true);
    setError(undefined);
    try {
      const next = p.status === 'active' ? 'suspended' : 'active';
      await run(() => client.setProductStatus(productId, next));
      toast(next === 'suspended' ? `Suspended ${productId}` : `Reactivated ${productId}`);
      setConfirmStatus(false);
      product.reload();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Page
      title={productId}
      subtitle={
        <>
          <Link to="/platform/products">Products</Link> › <span className="mono">{productId}</span>
        </>
      }
      actions={
        p && (
          <>
            {canOpen && (
              <Link className="btn primary" to={`/p/${encodeURIComponent(productId)}`}>
                <Icon name="arrowRight" size={16} /> Open product console
              </Link>
            )}
            {can('tenants:manage') && (
              <button
                type="button"
                className={`btn ${p.status === 'active' ? 'danger' : ''}`}
                onClick={() => setConfirmStatus(true)}
              >
                {p.status === 'active' ? 'Suspend product' : 'Reactivate product'}
              </button>
            )}
          </>
        )
      }
    >
      <ErrorState error={product.error} onRetry={product.reload} />
      {p && (
        <div className="grid g-4" style={{ marginBottom: 16 }}>
          <Card>
            <div className="kpi-label">Status</div>
            <div style={{ marginTop: 8 }}>
              <StatusBadge status={p.status} />
            </div>
          </Card>
          <Card>
            <div className="kpi-label">Customers</div>
            <div className="kpi-value">{num(p.customerCount)}</div>
          </Card>
          <Card>
            <div className="kpi-label">Active API keys</div>
            <div className="kpi-value">{num(p.activeKeyCount)}</div>
          </Card>
          <Card>
            <div className="kpi-label">Provider credentials</div>
            <div className="chips" style={{ marginTop: 8 }}>
              {Object.keys(p.credentialsByStatus).length === 0
                ? '—'
                : Object.entries(p.credentialsByStatus).map(([s, n]) => (
                    <Badge key={s}>
                      {s} {n}
                    </Badge>
                  ))}
            </div>
          </Card>
        </div>
      )}
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'customers', label: 'Customers' },
          { value: 'keys', label: 'API keys' },
          { value: 'grants', label: 'Access grants' },
          { value: 'usage', label: 'Usage' },
          { value: 'audit', label: 'Audit trail' },
        ]}
      />
      {tab === 'customers' && <Customers productId={productId} onChange={product.reload} />}
      {tab === 'keys' && <Keys productId={productId} onChange={product.reload} />}
      {tab === 'grants' && <Grants productId={productId} />}
      {tab === 'usage' && <Usage productId={productId} />}
      {tab === 'audit' && <Audit productId={productId} />}
      {confirmStatus && p && (
        <Confirm
          title={p.status === 'active' ? `Suspend ${productId}?` : `Reactivate ${productId}?`}
          confirmLabel={p.status === 'active' ? 'Suspend' : 'Reactivate'}
          danger={p.status === 'active'}
          pending={pending}
          error={error}
          onClose={() => setConfirmStatus(false)}
          onConfirm={() => void toggleStatus()}
        >
          {p.status === 'active'
            ? 'Every API key of this product stops working immediately (403) until it is reactivated. Data is kept.'
            : 'Its active API keys start working again.'}
        </Confirm>
      )}
    </Page>
  );
}

// ---- customers ------------------------------------------------------------------------------

function Customers({ productId, onChange }: { productId: string; onChange: () => void }) {
  const { client, run, can } = useSignedInAdmin();
  const toast = useToast();
  const list = useLoad(async () => (await run(() => client.customers(productId))).customers, [client, productId]);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(undefined);

  const toggle = async (c: CustomerRow) => {
    setBusy(c.id);
    setError(undefined);
    try {
      const next = c.status === 'active' ? 'suspended' : 'active';
      await run(() => client.setCustomerStatus(productId, c.id, next));
      toast(`${c.id} is now ${next}`);
      list.reload();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card
      flush
      title="Customer tenants"
      hint="Organizations inside the product. A parent link grants nothing by itself; use access grants."
      actions={
        can('tenants:manage') && (
          <button type="button" className="btn sm primary" onClick={() => setCreating(true)}>
            <Icon name="plus" size={14} /> Add customer
          </button>
        )
      }
    >
      <ErrorState error={list.error ?? error} onRetry={list.reload} />
      {list.loading && !list.data ? (
        <div style={{ padding: 18 }}>
          <Loading />
        </div>
      ) : (list.data ?? []).length === 0 ? (
        <Empty icon="users" title="No customers yet" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Customer</th>
                <th>Parent</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data!.map((c) => (
                <tr key={c.id}>
                  <td className="mono">{c.id}</td>
                  <td className="mono">{c.parentCustomerTenantId ?? '—'}</td>
                  <td>
                    <StatusBadge status={c.status} />
                  </td>
                  <td className="num">
                    {can('tenants:manage') && (
                      <button type="button" className="btn sm" disabled={busy === c.id} onClick={() => void toggle(c)}>
                        {c.status === 'active' ? 'Suspend' : 'Reactivate'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && (
        <CreateCustomer
          productId={productId}
          customers={list.data ?? []}
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            list.reload();
            onChange();
          }}
        />
      )}
    </Card>
  );
}

function CreateCustomer({
  productId,
  customers,
  onClose,
  onCreated,
}: {
  productId: string;
  customers: readonly CustomerRow[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const { client, run } = useSignedInAdmin();
  const toast = useToast();
  const [id, setId] = useState('');
  const [parent, setParent] = useState('');
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const invalid = id !== '' && !ID_PATTERN.test(id);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await run(() => client.createCustomer(productId, id, parent === '' ? null : parent));
      toast(`Added ${id}`);
      onCreated();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal title="Add customer" onClose={onClose}>
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <Field
          label="Customer ID"
          hint="The product's own identifier for the organization."
          error={invalid ? 'Letters, digits, ".", "_", ":" or "-"' : undefined}
        >
          <input
            className="input mono"
            id="new-customer-id"
            value={id}
            onChange={(e) => setId(e.target.value.trim())}
          />
        </Field>
        <Field label="Parent customer (optional)">
          <select
            className="select"
            id="new-customer-parent"
            value={parent}
            onChange={(e) => setParent(e.target.value)}
          >
            <option value="">None</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.id}
              </option>
            ))}
          </select>
        </Field>
        <ErrorState error={error} />
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={pending || id === '' || invalid}>
            {pending && <span className="spinner" />}
            Add customer
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---- API keys -------------------------------------------------------------------------------

function Keys({ productId, onChange }: { productId: string; onChange: () => void }) {
  const { client, run, can } = useSignedInAdmin();
  const toast = useToast();
  const list = useLoad(
    async () => (can('keys:read') ? (await run(() => client.keys(productId))).keys : null),
    [client, productId],
  );
  const [issuing, setIssuing] = useState(false);
  const [now] = useState(() => Date.now());
  const [revoking, setRevoking] = useState<KeyRow | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);

  if (list.data === null) {
    return (
      <Card>
        <NeedsAdmin permissions={['keys:read']} />
      </Card>
    );
  }

  const revoke = async () => {
    if (!revoking) return;
    setPending(true);
    setError(undefined);
    try {
      await run(() => client.revokeKey(productId, revoking.keyId));
      toast(`Revoked ${revoking.name}`);
      setRevoking(null);
      list.reload();
      onChange();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Card
      flush
      title="Platform API keys"
      hint="Used by the product's backend, or by a person signing in to the product console. Secrets are shown once."
      actions={
        can('keys:manage') && (
          <button type="button" className="btn sm primary" onClick={() => setIssuing(true)}>
            <Icon name="key" size={14} /> Issue key
          </button>
        )
      }
    >
      <ErrorState error={list.error} onRetry={list.reload} />
      {list.loading && !list.data ? (
        <div style={{ padding: 18 }}>
          <Loading />
        </div>
      ) : (list.data ?? []).length === 0 ? (
        <Empty icon="key" title="No API keys" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Key ID</th>
                <th>Scopes</th>
                <th>Limited to</th>
                <th>Expires</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data!.map((k) => {
                const expired = k.expiresAt !== null && Date.parse(k.expiresAt) < now;
                return (
                  <tr key={k.keyId}>
                    <td className="strong">{k.name}</td>
                    <td className="mono small">{k.keyId}</td>
                    <td className="small">
                      {k.scopes.length === PLATFORM_ACTIONS.length
                        ? `all ${PLATFORM_ACTIONS.length}`
                        : `${k.scopes.length} scopes`}
                    </td>
                    <td className="small mono">{k.allowedCustomerTenantIds?.join(', ') ?? 'any customer'}</td>
                    <td className="nowrap">{k.expiresAt ? relative(k.expiresAt) : 'never'}</td>
                    <td>
                      <StatusBadge status={k.status === 'active' && expired ? 'expired' : k.status} />
                    </td>
                    <td className="num">
                      {can('keys:manage') && k.status === 'active' && (
                        <button type="button" className="btn sm danger" onClick={() => setRevoking(k)}>
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {issuing && (
        <IssueKey
          productId={productId}
          onClose={() => setIssuing(false)}
          onIssued={() => {
            list.reload();
            onChange();
          }}
        />
      )}
      {revoking && (
        <Confirm
          title={`Revoke ${revoking.name}?`}
          confirmLabel="Revoke key"
          danger
          pending={pending}
          error={error}
          onClose={() => setRevoking(null)}
          onConfirm={() => void revoke()}
        >
          Requests with this key fail from the next call, including background jobs queued with it. This cannot be
          undone.
        </Confirm>
      )}
    </Card>
  );
}

type Preset = keyof typeof ROLE_PRESETS;

function IssueKey({ productId, onClose, onIssued }: { productId: string; onClose: () => void; onIssued: () => void }) {
  const { client, run } = useSignedInAdmin();
  const customers = useLoad(async () => (await run(() => client.customers(productId))).customers, [client, productId]);
  const [name, setName] = useState('');
  const [preset, setPreset] = useState<Preset | 'custom'>('developer');
  const [scopes, setScopes] = useState<PlatformAction[]>([...ROLE_PRESETS.developer]);
  const [limit, setLimit] = useState<string[]>([]);
  const [expires, setExpires] = useState('30');
  const [issued, setIssued] = useState<{ plaintext: string; key: KeyRow } | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const nameInvalid = name !== '' && !/^[\w .:-]{1,100}$/.test(name);
  const expiresValue = expires.trim() === '' ? null : Number(expires);
  const expiresInvalid =
    expiresValue !== null && (!Number.isInteger(expiresValue) || expiresValue < 1 || expiresValue > 9999);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      const result = await run(() =>
        client.issueKey(productId, {
          name: name.trim(),
          scopes,
          expiresInDays: expiresValue,
          allowedCustomerTenantIds: limit.length === 0 ? null : limit,
          allowedResourceTypes: null,
        }),
      );
      setIssued(result);
      onIssued();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  if (issued) {
    return (
      <Modal title="Copy the API key now" onClose={onClose}>
        <div className="stack">
          <Callout tone="warn">
            This is the only time the full key is shown. Store it in the product's secret store (or give it to the
            person who will sign in to the product console). Closing this dialog discards it.
          </Callout>
          <CodeBlock>{issued.plaintext}</CodeBlock>
          <dl className="kv small">
            <dt>Key ID</dt>
            <dd className="mono">{issued.key.keyId}</dd>
            <dt>Expires</dt>
            <dd>{issued.key.expiresAt ? dateTime(issued.key.expiresAt) : 'never'}</dd>
          </dl>
          <div className="modal-foot">
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                setIssued(null);
                onClose();
              }}
            >
              I have stored it
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal wide title={`Issue an API key for ${productId}`} onClose={onClose}>
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <div className="form-grid">
          <Field
            label="Name"
            hint="Who or what uses it, e.g. backend-prod or console-alice."
            error={nameInvalid ? 'Letters, digits, spaces, ".", ":", "_" or "-"' : undefined}
          >
            <input className="input" id="key-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field
            label="Expires after (days)"
            hint="Empty: never. Short-lived keys are safer, especially for people."
            error={expiresInvalid ? '1 to 9999 days' : undefined}
          >
            <input
              className="input"
              id="key-expires"
              type="number"
              min={1}
              max={9999}
              value={expires}
              onChange={(e) => setExpires(e.target.value)}
            />
          </Field>
        </div>
        <Field label="Role preset" group>
          <div className="chips">
            {(Object.keys(ROLE_PRESETS) as Preset[]).map((p) => (
              <button
                key={p}
                type="button"
                className="chip"
                aria-pressed={preset === p}
                onClick={() => {
                  setPreset(p);
                  setScopes([...ROLE_PRESETS[p]]);
                }}
              >
                {ROLE_INFO[p].label}
              </button>
            ))}
            <button
              type="button"
              className="chip"
              aria-pressed={preset === 'custom'}
              onClick={() => setPreset('custom')}
            >
              Custom
            </button>
          </div>
        </Field>
        <div className="matrix">
          {PLATFORM_ACTIONS.map((a) => {
            const on = scopes.includes(a);
            return (
              <button
                key={a}
                type="button"
                className={`scope-cell ${on ? 'on' : 'off'}`}
                style={{ textAlign: 'left', cursor: 'pointer', font: 'inherit', color: 'inherit' }}
                aria-pressed={on}
                onClick={() => {
                  setPreset('custom');
                  setScopes((s) => (on ? s.filter((x) => x !== a) : [...s, a]));
                }}
              >
                <Icon name={on ? 'circleCheck' : 'circleX'} />
                <span>
                  <span className="mono strong" style={{ display: 'block' }}>
                    {a}
                  </span>
                  <span className="small muted">{SCOPE_DESCRIPTIONS[a]}</span>
                </span>
              </button>
            );
          })}
        </div>
        <Field
          label="Limit to customers (optional)"
          hint="When set, every request with this key must name one of these customers."
          group
        >
          {customers.data && customers.data.length > 0 ? (
            <ChipSelect
              label="Allowed customers"
              options={customers.data.map((c) => c.id)}
              value={limit}
              onChange={setLimit}
            />
          ) : (
            <span className="small muted">This product has no customers yet.</span>
          )}
        </Field>
        <ErrorState error={error} />
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn primary"
            disabled={pending || name.trim() === '' || nameInvalid || expiresInvalid || scopes.length === 0}
          >
            {pending && <span className="spinner" />}
            Issue key
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---- grants ---------------------------------------------------------------------------------

function Grants({ productId }: { productId: string }) {
  const { client, run, can } = useSignedInAdmin();
  const toast = useToast();
  const list = useLoad(
    async () => (can('grants:read') ? (await run(() => client.grants(productId))).grants : null),
    [client, productId],
  );
  const customers = useLoad(async () => (await run(() => client.customers(productId))).customers, [client, productId]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<unknown>(undefined);

  if (list.data === null) {
    return (
      <Card>
        <NeedsAdmin permissions={['grants:read']} />
      </Card>
    );
  }
  const describe = (id: string | null, kind: 'grantee' | 'target') =>
    id === null
      ? kind === 'grantee'
        ? 'Product-level callers'
        : 'Product-level data'
      : id === '*'
        ? 'Every customer'
        : id;

  const remove = async (id: string) => {
    setError(undefined);
    try {
      await run(() => client.deleteGrant(productId, id));
      toast('Grant deleted');
      list.reload();
    } catch (err: unknown) {
      setError(err);
    }
  };

  return (
    <Card
      flush
      title="Access grants"
      hint="The only way to reach across the hierarchy: parent to child, siblings, or product-wide reports."
      actions={
        can('grants:manage') && (
          <button type="button" className="btn sm primary" onClick={() => setCreating(true)}>
            <Icon name="link" size={14} /> New grant
          </button>
        )
      }
    >
      <ErrorState error={list.error ?? error} onRetry={list.reload} />
      {list.loading && !list.data ? (
        <div style={{ padding: 18 }}>
          <Loading />
        </div>
      ) : (list.data ?? []).length === 0 ? (
        <Empty icon="link" title="No grants. Every tenant sees only its own data." />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Who</th>
                <th>Whose data</th>
                <th>Actions</th>
                <th>Resources</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data!.map((g) => (
                <tr key={g.id}>
                  <td>{describe(g.granteeCustomerTenantId, 'grantee')}</td>
                  <td>{describe(g.targetCustomerTenantId, 'target')}</td>
                  <td>
                    <div className="chips">
                      {g.actions.map((a) => (
                        <Badge key={a}>{a}</Badge>
                      ))}
                    </div>
                  </td>
                  <td>{g.includeResourceScoped ? 'included' : 'excluded'}</td>
                  <td className="num">
                    {can('grants:manage') && (
                      <button
                        type="button"
                        className="btn sm danger"
                        onClick={() => void remove(g.id)}
                        aria-label="Delete grant"
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && (
        <CreateGrant
          productId={productId}
          customers={customers.data ?? []}
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            list.reload();
          }}
        />
      )}
    </Card>
  );
}

function CreateGrant({
  productId,
  customers,
  onClose,
  onCreated,
}: {
  productId: string;
  customers: readonly CustomerRow[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const { client, run } = useSignedInAdmin();
  const toast = useToast();
  const [grantee, setGrantee] = useState<string>('__product');
  const [target, setTarget] = useState<string>('*');
  const [actions, setActions] = useState<PlatformAction[]>(['usage:read']);
  const [resources, setResources] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const toValue = (v: string) => (v === '__product' ? null : v);
  const same = grantee === target;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await run(() =>
        client.createGrant(productId, {
          granteeCustomerTenantId: toValue(grantee),
          targetCustomerTenantId: toValue(target),
          includeResourceScoped: resources,
          actions,
        }),
      );
      toast('Grant created');
      onCreated();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal wide title="New access grant" onClose={onClose}>
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <div className="form-grid">
          <Field label="Who gets access">
            <select className="select" id="grant-grantee" value={grantee} onChange={(e) => setGrantee(e.target.value)}>
              <option value="__product">Product-level callers</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  Customer {c.id}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Whose data" error={same ? 'A tenant already has access to its own data' : undefined}>
            <select className="select" id="grant-target" value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="*">Every customer (*)</option>
              <option value="__product">Product-level data</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  Customer {c.id}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Actions" hint="Only these scopes are extended. The caller's key must still carry them." group>
          <ChipSelect label="Actions" options={PLATFORM_ACTIONS} value={actions} onChange={setActions} />
        </Field>
        <label className="check">
          <input
            type="checkbox"
            id="grant-resources"
            checked={resources}
            onChange={(e) => setResources(e.target.checked)}
          />
          Include resource-scoped records under the target
        </label>
        <Callout>
          Product-wide usage reports need: product-level callers → every customer, with{' '}
          <span className="mono">usage:read</span>.
        </Callout>
        <ErrorState error={error} />
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={pending || same || actions.length === 0}>
            {pending && <span className="spinner" />}
            Create grant
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---- usage and audit ------------------------------------------------------------------------

function Usage({ productId }: { productId: string }) {
  const { client, run, can } = useSignedInAdmin();
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const [groupBy, setGroupBy] = useState<AdminGroupBy[]>(['customer']);
  const usage = useLoad(
    async () =>
      can('monitoring:read')
        ? run(() =>
            client.productUsage(productId, {
              from: utcDay(1 - Number(days)).toISOString(),
              to: utcDay(1).toISOString(),
              groupBy,
            }),
          )
        : null,
    [client, productId, days, groupBy.join(',')],
  );
  if (usage.data === null) {
    return (
      <Card>
        <NeedsAdmin permissions={['monitoring:read']} />
      </Card>
    );
  }
  const rows = usage.data?.rows ?? [];
  const label = (g: Partial<Record<AdminGroupBy, string | null>>) =>
    groupBy.map((k) => g[k] ?? (k === 'customer' ? '(product level)' : '(none)')).join(' · ') || 'All requests';
  return (
    <div className="stack">
      <Card>
        <div className="row" style={{ gap: 16, alignItems: 'flex-end' }}>
          <Field label="Period" group>
            <Segmented
              label="Period"
              value={days}
              onChange={setDays}
              options={[
                { value: '7', label: '7 days' },
                { value: '30', label: '30 days' },
                { value: '90', label: '90 days' },
              ]}
            />
          </Field>
          <Field label="Group by (up to 4)" group>
            <ChipSelect label="Group by" options={GROUP_BY} value={groupBy} onChange={(v) => setGroupBy(v)} max={4} />
          </Field>
        </div>
      </Card>
      <ErrorState error={usage.error} onRetry={usage.reload} />
      {usage.loading && !usage.data ? (
        <Card>
          <Loading />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <Empty icon="chart" title="No requests in this period" />
        </Card>
      ) : (
        <div className="grid g-1-2">
          <Card title="Tokens by group">
            <HBars
              label="Tokens by group"
              format={short}
              rows={rows.slice(0, 8).map((r) => ({ key: label(r.group), value: r.totalTokens }))}
            />
          </Card>
          <Card flush title="Breakdown">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Group</th>
                    <th className="num">Requests</th>
                    <th className="num">Failed</th>
                    <th className="num">Attempts</th>
                    <th className="num">Tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      <td className="mono small">{label(r.group)}</td>
                      <td className="num">{num(r.requests)}</td>
                      <td className="num">{num(r.failed)}</td>
                      <td className="num">{num(r.attempts)}</td>
                      <td className="num strong">{num(r.totalTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}

function Audit({ productId }: { productId: string }) {
  const { client, run, can } = useSignedInAdmin();
  const events = useLoad(
    async () => (can('audit:read') ? (await run(() => client.productAudit(productId))).events : null),
    [client, productId],
  );
  const [open, setOpen] = useState<string | null>(null);
  if (events.data === null) {
    return (
      <Card>
        <NeedsAdmin permissions={['audit:read']} />
      </Card>
    );
  }
  return (
    <Card
      flush
      title="Product audit trail"
      hint="Changes by the product's own keys and by platform administrators (actor admin:…)."
    >
      <ErrorState error={events.error} onRetry={events.reload} />
      {events.loading && !events.data ? (
        <div style={{ padding: 18 }}>
          <Loading />
        </div>
      ) : (events.data ?? []).length === 0 ? (
        <Empty icon="shield" title="No audit events" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Action</th>
                <th>Target</th>
                <th>Actor</th>
                <th>Outcome</th>
              </tr>
            </thead>
            <tbody>
              {events.data!.map((e) => (
                <tr key={e.id} className="clickable" onClick={() => setOpen(open === e.id ? null : e.id)}>
                  <td className="nowrap" title={dateTime(e.occurredAt)}>
                    {relative(e.occurredAt)}
                  </td>
                  <td className="mono small">{e.action}</td>
                  <td className="small">
                    {e.targetType} <span className="mono muted">{e.targetId?.slice(0, 24)}</span>
                    {open === e.id && <Json value={e.metadata} />}
                  </td>
                  <td className="mono small">{e.actorId ?? (e.apiKeyId ? `key ${e.apiKeyId.slice(0, 8)}…` : '—')}</td>
                  <td>
                    <StatusBadge status={e.outcome} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
