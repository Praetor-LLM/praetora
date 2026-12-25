import { type FormEvent, useState } from 'react';
import { useSignedInAdmin } from '../../admin-session';
import {
  type AdminAccount,
  ADMIN_PERMISSIONS,
  ADMIN_ROLES,
  type AdminPermission,
  type AdminRole,
  PERMISSION_DESCRIPTIONS,
  ROLE_PERMISSIONS,
  ROLE_SUMMARY,
} from '../../api/admin';
import { Page } from '../../layout/Shell';
import { type PlatformAction, PLATFORM_ACTIONS } from '../../api/types';
import { relative } from '../../lib/format';
import { ROLE_PRESETS } from '../../lib/roles';
import { useLoad } from '../../lib/useLoad';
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
  Loading,
  Modal,
  NeedsAdmin,
  StatusBadge,
  useToast,
} from '../../ui/primitives';

type Action = 'disable' | 'enable' | 'reset-mfa' | 'unlock' | 'reset-password' | 'revoke-sessions';

const ACTION_COPY: Record<Action, { title: string; body: string; label: string; danger: boolean }> = {
  disable: {
    title: 'Disable this user?',
    body: 'They are signed out everywhere and cannot sign in until re-enabled.',
    label: 'Disable',
    danger: true,
  },
  enable: { title: 'Enable this administrator?', body: 'They can sign in again.', label: 'Enable', danger: false },
  'reset-password': {
    title: 'Reset the password?',
    body: 'A one-time password is created and shown once. They are signed out everywhere and must choose a new password at next sign-in.',
    label: 'Reset password',
    danger: true,
  },
  'reset-mfa': {
    title: 'Reset two-step verification?',
    body: 'Their authenticator and recovery codes stop working. They must set up an authenticator again at next sign-in. Use this when they lost their device.',
    label: 'Reset two-step verification',
    danger: true,
  },
  unlock: {
    title: 'Unlock this account?',
    body: 'Clears the lock from repeated failed sign-ins.',
    label: 'Unlock',
    danger: false,
  },
  'revoke-sessions': {
    title: 'Sign them out everywhere?',
    body: 'Every active session of this administrator ends now.',
    label: 'Sign out everywhere',
    danger: true,
  },
};

export function Administrators() {
  const { client, run, can, info } = useSignedInAdmin();
  const toast = useToast();
  const list = useLoad(async () => (can('admins:read') ? (await run(() => client.admins())).admins : null), [client]);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AdminAccount | null>(null);
  const [action, setAction] = useState<{ action: Action; admin: AdminAccount } | null>(null);
  const [password, setPassword] = useState<{ username: string; value: string } | null>(null);
  const [access, setAccess] = useState<AdminAccount | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const manage = can('admins:manage');

  if (list.data === null) {
    return (
      <Page title="Users">
        <Card>
          <NeedsAdmin permissions={['admins:read']} />
        </Card>
      </Page>
    );
  }

  const perform = async () => {
    if (!action) return;
    setPending(true);
    setError(undefined);
    try {
      const { admin } = action;
      if (action.action === 'reset-password') {
        const res = await run(() => client.resetAdminPassword(admin.id));
        setPassword({ username: admin.username, value: res.temporaryPassword });
      } else if (action.action === 'revoke-sessions') {
        const res = await run(() => client.revokeAdminSessions(admin.id));
        toast(`Ended ${res.revoked} session(s) for ${admin.username}`);
      } else {
        await run(() => client.adminAction(admin.id, action.action as 'disable' | 'enable' | 'reset-mfa' | 'unlock'));
        toast(`${ACTION_COPY[action.action].label}: ${admin.username}`);
      }
      setAction(null);
      list.reload();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  // You can only manage accounts whose permissions you hold, and never your own here.
  const manageable = (a: AdminAccount) =>
    manage && a.id !== info.admin.id && a.permissions.every((p) => info.admin.permissions.includes(p));

  return (
    <Page
      title="Users"
      subtitle="Manage accounts and installation roles here. Organization memberships and direct product grants can also give users access to product consoles."
      actions={
        manage && (
          <button type="button" className="btn primary" onClick={() => setCreating(true)}>
            <Icon name="plus" size={16} /> Add user
          </button>
        )
      }
    >
      <div className="stack">
        <ErrorState error={list.error} onRetry={list.reload} />
        {list.loading && !list.data ? (
          <Card>
            <Loading />
          </Card>
        ) : (list.data ?? []).length === 0 ? (
          <Card>
            <Empty icon="users" title="No users" />
          </Card>
        ) : (
          <Card flush>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>User</th>
                    <th>Role</th>
                    <th>Status</th>
                    <th>Two-step</th>
                    <th>Last sign-in</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {list.data!.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <div className="strong">
                          {a.displayName} {a.id === info.admin.id && <Badge tone="accent">you</Badge>}
                        </div>
                        <div className="small muted mono">{a.username}</div>
                        {a.role === 'member' && <div className="small mono muted">{a.id}</div>}
                      </td>
                      <td>
                        <Badge>{a.role}</Badge>
                        <div className="small muted">{a.permissions.length} permissions</div>
                      </td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          <StatusBadge status={a.status} />
                          {a.locked && <Badge tone="bad">locked</Badge>}
                          {a.mustChangePassword && <Badge tone="warn">password pending</Badge>}
                        </div>
                      </td>
                      <td>{a.mfaEnabled ? <Badge tone="good">on</Badge> : <Badge tone="warn">not set up</Badge>}</td>
                      <td className="nowrap">{a.lastLoginAt ? relative(a.lastLoginAt) : 'never'}</td>
                      <td className="num">
                        {manageable(a) && (
                          <div className="row" style={{ justifyContent: 'flex-end', gap: 6, flexWrap: 'nowrap' }}>
                            <button type="button" className="btn sm" onClick={() => setEditing(a)}>
                              Edit
                            </button>
                            <button type="button" className="btn sm" onClick={() => setAccess(a)}>
                              Product access
                            </button>
                            <select
                              className="select"
                              style={{ height: 30, width: 150 }}
                              aria-label={`More actions for ${a.username}`}
                              value=""
                              onChange={(e) => {
                                if (e.target.value) setAction({ action: e.target.value as Action, admin: a });
                              }}
                            >
                              <option value="">More…</option>
                              {a.status === 'active' ? (
                                <option value="disable">Disable</option>
                              ) : (
                                <option value="enable">Enable</option>
                              )}
                              <option value="reset-password">Reset password</option>
                              <option value="reset-mfa">Reset two-step</option>
                              {a.locked && <option value="unlock">Unlock</option>}
                              <option value="revoke-sessions">Sign out everywhere</option>
                            </select>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
        <Callout>
          Account changes ask for a fresh authenticator code. You cannot change your own account here (use My security),
          grant permissions you do not hold, or manage someone with permissions you lack.
        </Callout>
      </div>
      {creating && (
        <AdminForm
          onClose={() => setCreating(false)}
          onSaved={(created) => {
            setCreating(false);
            if (created) setPassword(created);
            list.reload();
          }}
        />
      )}
      {editing && (
        <AdminForm
          existing={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            list.reload();
          }}
        />
      )}
      {action && (
        <Confirm
          title={ACTION_COPY[action.action].title}
          confirmLabel={ACTION_COPY[action.action].label}
          danger={ACTION_COPY[action.action].danger}
          pending={pending}
          error={error}
          onClose={() => {
            setAction(null);
            setError(undefined);
          }}
          onConfirm={() => void perform()}
        >
          <strong>{action.admin.displayName}</strong> ({action.admin.username}). {ACTION_COPY[action.action].body}
        </Confirm>
      )}
      {access && <ProductAccessDialog user={access} onClose={() => setAccess(null)} />}
      {password && (
        <Modal title={`One-time password for ${password.username}`} onClose={() => setPassword(null)}>
          <div className="stack">
            <Callout tone="warn">
              Shown only now. Send it to {password.username} over a separate, private channel. At first sign-in they
              choose their own password and set up an authenticator app.
            </Callout>
            <CodeBlock>{password.value}</CodeBlock>
            <div className="modal-foot">
              <button type="button" className="btn primary" onClick={() => setPassword(null)}>
                Done
              </button>
            </div>
          </div>
        </Modal>
      )}
    </Page>
  );
}

function AdminForm({
  existing,
  onClose,
  onSaved,
}: {
  existing?: AdminAccount;
  onClose: () => void;
  onSaved: (created?: { username: string; value: string }) => void;
}) {
  const { client, run, info } = useSignedInAdmin();
  const toast = useToast();
  const [username, setUsername] = useState(existing?.username ?? '');
  const [displayName, setDisplayName] = useState(existing?.displayName ?? '');
  const [role, setRole] = useState<AdminRole>(existing?.role ?? 'viewer');
  const [custom, setCustom] = useState<AdminPermission[]>([...(existing?.permissions ?? [])]);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const mine = info.admin.permissions;
  const effective = role === 'custom' ? custom : ROLE_PERMISSIONS[role];
  const beyondMine = effective.filter((p) => !mine.includes(p));
  const usernameInvalid = !existing && username !== '' && !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username.toLowerCase());

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      const permissions = role === 'custom' ? custom : undefined;
      if (existing) {
        await run(() =>
          client.updateAdmin(existing.id, {
            displayName: displayName.trim(),
            role,
            ...(permissions ? { permissions } : {}),
          }),
        );
        toast(`Updated ${existing.username}`);
        onSaved();
      } else {
        const res = await run(() =>
          client.createAdmin({
            username: username.trim().toLowerCase(),
            displayName: displayName.trim(),
            role,
            ...(permissions ? { permissions } : {}),
          }),
        );
        toast(`Created ${res.admin.username}`);
        onSaved({ username: res.admin.username, value: res.temporaryPassword });
      }
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal wide title={existing ? `Edit ${existing.username}` : 'Add user'} onClose={onClose}>
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <div className="form-grid">
          <Field
            label="Username"
            hint={existing ? 'Usernames cannot change.' : 'Lowercase, 3-64 characters.'}
            error={usernameInvalid ? 'Lowercase letters, digits, ".", "_" or "-"' : undefined}
          >
            <input
              className="input mono"
              id="admin-form-username"
              disabled={existing !== undefined}
              autoCapitalize="none"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </Field>
          <Field label="Display name">
            <input
              className="input"
              id="admin-form-name"
              maxLength={100}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </Field>
        </div>
        <Field label="Role" group>
          <div className="stack" style={{ gap: 8 }}>
            {ADMIN_ROLES.map((r) => {
              const perms = r === 'custom' ? [] : ROLE_PERMISSIONS[r];
              const blocked = perms.some((p) => !mine.includes(p));
              return (
                <button
                  key={r}
                  type="button"
                  className="persona"
                  aria-pressed={role === r}
                  disabled={blocked}
                  style={blocked ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
                  onClick={() => setRole(r)}
                >
                  <span>
                    <span className="strong" style={{ textTransform: 'capitalize' }}>
                      {r}
                    </span>
                    <span className="small muted" style={{ display: 'block' }}>
                      {ROLE_SUMMARY[r]}
                      {blocked && ' You cannot grant this role.'}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </Field>
        {role === 'custom' && (
          <div className="matrix">
            {ADMIN_PERMISSIONS.map((p) => {
              const on = custom.includes(p);
              const allowed = mine.includes(p);
              return (
                <button
                  key={p}
                  type="button"
                  className={`scope-cell ${on ? 'on' : 'off'}`}
                  style={{
                    textAlign: 'left',
                    cursor: allowed ? 'pointer' : 'not-allowed',
                    font: 'inherit',
                    color: 'inherit',
                  }}
                  aria-pressed={on}
                  disabled={!allowed}
                  onClick={() => setCustom((c) => (on ? c.filter((x) => x !== p) : [...c, p]))}
                >
                  <Icon name={on ? 'circleCheck' : 'circleX'} />
                  <span>
                    <span className="mono strong" style={{ display: 'block' }}>
                      {p}
                    </span>
                    <span className="small muted">{PERMISSION_DESCRIPTIONS[p]}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {beyondMine.length > 0 && <Callout tone="warn">You cannot grant: {beyondMine.join(', ')}.</Callout>}
        {!existing && (
          <Callout>
            A one-time password is shown after you save. At first sign-in they choose their own password and set up an
            authenticator app before they can do anything else. Use Product access for direct grants. See Docs for
            organization membership.
          </Callout>
        )}
        <ErrorState error={error} />
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn primary"
            disabled={
              pending ||
              displayName.trim() === '' ||
              (!existing && (username === '' || usernameInvalid)) ||
              beyondMine.length > 0 ||
              (effective.length === 0 && role !== 'member')
            }
          >
            {pending && <span className="spinner" />}
            {existing ? 'Save changes' : 'Create user'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

type AccessPreset = 'full' | 'read' | 'developer' | 'custom';

const PRESET_SCOPES: Record<Exclude<AccessPreset, 'custom'>, readonly PlatformAction[]> = {
  full: PLATFORM_ACTIONS,
  read: PLATFORM_ACTIONS.filter((a) => a.endsWith(':read')),
  developer: ROLE_PRESETS.developer,
};

// Direct product grants only. Organization memberships are managed separately (ADR 0030).
function ProductAccessDialog({ user, onClose }: { user: AdminAccount; onClose: () => void }) {
  const { client, run, can } = useSignedInAdmin();
  const toast = useToast();
  const access = useLoad(() => run(() => client.productAccess(user.id)), [client, user.id]);
  const products = useLoad(
    async () =>
      can('tenants:read')
        ? (await run(() => client.products())).products.map((p) => p.id)
        : (await run(() => client.myProducts())).products.map((p) => p.productTenantId),
    [client],
  );
  const [product, setProduct] = useState('');
  const [preset, setPreset] = useState<AccessPreset>('read');
  const [scopes, setScopes] = useState<PlatformAction[]>([...PRESET_SCOPES.read]);
  const [allCustomers, setAllCustomers] = useState(true);
  const [customers, setCustomers] = useState<string[]>([]);
  const customerList = useLoad(
    async () =>
      product !== '' && can('tenants:read')
        ? (await run(() => client.customers(product))).customers.map((c) => c.id)
        : [],
    [client, product],
  );
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const manage = can('admins:manage');

  const save = async () => {
    setPending(true);
    setError(undefined);
    try {
      await run(() =>
        client.grantProductAccess(user.id, product, {
          scopes,
          allowedCustomerTenantIds: allCustomers ? null : customers,
        }),
      );
      toast(`${user.username} can open ${product}`);
      setProduct('');
      access.reload();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  const remove = async (productId: string) => {
    setError(undefined);
    try {
      await run(() => client.revokeProductAccess(user.id, productId));
      toast(`Removed ${productId}`);
      access.reload();
    } catch (err: unknown) {
      setError(err);
    }
  };

  return (
    <Modal wide title={`Product access · ${user.displayName}`} onClose={onClose}>
      <div className="stack">
        {access.data?.roleAccess && (
          <Callout>
            Their role already opens every product console{' '}
            {access.data.roleAccess === 'manage' ? 'with full access' : 'read-only'}. A grant can add actions for the
            customers it covers.
          </Callout>
        )}
        <ErrorState error={access.error ?? error} />
        {access.loading && !access.data ? (
          <Loading />
        ) : (access.data?.grants ?? []).length === 0 ? (
          <Empty icon="building" title="No product grants" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Scopes</th>
                  <th>Customers</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {access.data!.grants.map((g) => (
                  <tr key={g.productTenantId}>
                    <td className="mono strong">{g.productTenantId}</td>
                    <td className="small">
                      {g.scopes.length === PLATFORM_ACTIONS.length ? 'Full access' : g.scopes.join(', ')}
                    </td>
                    <td className="small mono">{g.allowedCustomerTenantIds?.join(', ') ?? 'all'}</td>
                    <td className="num">
                      {manage && (
                        <button type="button" className="btn sm danger" onClick={() => void remove(g.productTenantId)}>
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {manage && (
          <div className="card" style={{ background: 'var(--surface-2)' }}>
            <div className="stack" style={{ gap: 12 }}>
              <div className="strong">Give access to a product</div>
              <Field label="Product">
                <select
                  className="select"
                  id="access-product"
                  value={product}
                  onChange={(e) => setProduct(e.target.value)}
                >
                  <option value="">Choose…</option>
                  {(products.data ?? []).map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Access" group>
                <div className="chips">
                  {(
                    [
                      ['read', 'Read-only'],
                      ['developer', 'Developer'],
                      ['full', 'Full access'],
                      ['custom', 'Custom'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className="chip"
                      aria-pressed={preset === value}
                      onClick={() => {
                        setPreset(value);
                        if (value !== 'custom') setScopes([...PRESET_SCOPES[value]]);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </Field>
              {preset === 'custom' && (
                <ChipSelect label="Scopes" options={PLATFORM_ACTIONS} value={scopes} onChange={setScopes} />
              )}
              <label className="check">
                <input
                  type="checkbox"
                  id="access-all-customers"
                  checked={allCustomers}
                  onChange={(e) => setAllCustomers(e.target.checked)}
                />
                All customers of the product
              </label>
              {!allCustomers &&
                (customerList.data && customerList.data.length > 0 ? (
                  <ChipSelect label="Customers" options={customerList.data} value={customers} onChange={setCustomers} />
                ) : (
                  <span className="small muted">Choose a product with customers to limit access to some of them.</span>
                ))}
              <button
                type="button"
                className="btn primary"
                style={{ alignSelf: 'flex-start' }}
                disabled={pending || product === '' || scopes.length === 0 || (!allCustomers && customers.length === 0)}
                onClick={() => void save()}
              >
                {pending && <span className="spinner" />}
                Save access
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
