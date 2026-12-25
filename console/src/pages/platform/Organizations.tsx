import { useState } from 'react';
import { useSignedInAdmin } from '../../admin-session';
import type { Membership, Organization, OrganizationRole } from '../../api/admin';
import { ID_PATTERN } from '../../api/types';
import { Page } from '../../layout/Shell';
import { dateTime } from '../../lib/format';
import { useLoad } from '../../lib/useLoad';
import { Card, Confirm, ErrorState, Field, Loading, StatusBadge, useToast } from '../../ui/primitives';

function useCommand(path: string, reload: () => void) {
  const { run, client } = useSignedInAdmin();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const toast = useToast();
  async function submit(body: unknown, success?: () => void) {
    setPending(true);
    setError(undefined);
    try {
      await run(() => client.request('POST', path, body));
      toast('Changes saved');
      reload();
      success?.();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  }
  return { pending, error, submit };
}

export function Organizations() {
  const { client } = useSignedInAdmin();
  const inventory = useLoad(() => client.organizations(), [client]);
  const [id, setId] = useState('');
  const [selection, setSelection] = useState('default');
  const command = useCommand('/organizations', inventory.reload);
  const org = inventory.data?.organizations.find((o) => o.id === selection);
  return (
    <Page title="Organizations" subtitle="Manage access, usage policies and administrators across this installation.">
      <div className="stack">
        <Card title="Create an organization" hint="The ID is permanent. Assign a member as owner after creation.">
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void command.submit({ action: 'create', organizationId: id }, () => {
                setSelection(id);
                setId('');
              });
            }}
          >
            <Field label="Organization ID">
              <input
                className="input"
                id="new-organization"
                value={id}
                onChange={(e) => setId(e.target.value.trim())}
                maxLength={128}
                required
              />
            </Field>
            <button type="submit" className="btn primary" disabled={!ID_PATTERN.test(id) || command.pending}>
              Create organization
            </button>
          </form>
          <ErrorState error={command.error} />
        </Card>
        <ErrorState error={inventory.error} onRetry={inventory.reload} />
        {inventory.loading && <Loading />}
        {inventory.data && (
          <Card title="Organization settings">
            <Field label="Select organization">
              <select className="select" value={selection} onChange={(e) => setSelection(e.target.value)}>
                {inventory.data.organizations.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.id} · {o.status}
                  </option>
                ))}
              </select>
            </Field>
          </Card>
        )}
        {org && inventory.data && (
          <>
            <Policy key={org.id + ':' + org.policyRevision} org={org} reload={inventory.reload} />
            <Members
              key={org.id}
              org={org.id}
              members={inventory.data.memberships.filter((m) => m.organizationId === org.id)}
              reload={inventory.reload}
              operator
            />
          </>
        )}
      </div>
    </Page>
  );
}

function Policy({ org, reload }: { org: Organization; reload: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const command = useCommand('/organizations', reload);
  const suspend = org.status === 'active';
  const [inherit, setInherit] = useState(org.allowedModels === null);
  const change = suspend ? 'Suspend' : 'Reactivate';
  return (
    <Card
      title={
        <>
          {org.id} <StatusBadge status={org.status} />
        </>
      }
      actions={
        <button
          type="button"
          disabled={command.pending}
          className={suspend ? 'btn danger' : 'btn'}
          onClick={() => setConfirm(true)}
        >
          {change} organization
        </button>
      }
    >
      {confirm && (
        <Confirm
          title={change + ' ' + org.id + '?'}
          confirmLabel={change}
          danger={suspend}
          error={command.error}
          pending={command.pending}
          onClose={() => setConfirm(false)}
          onConfirm={() =>
            void command.submit(
              { action: 'status', organizationId: org.id, status: suspend ? 'suspended' : 'active' },
              () => setConfirm(false),
            )
          }
        >
          {suspend
            ? 'This blocks new requests, delegated administration and queued work across all products.'
            : 'This lifts the organization hold. Product holds and policy restrictions still apply.'}
        </Confirm>
      )}
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          void command.submit({
            action: 'policy',
            organizationId: org.id,
            expectedRevision: org.policyRevision,
            entitled: data.has('entitled'),
            platformFunding: data.has('funding'),
            retrieval: data.has('retrieval'),
            dailyRequests: data.get('daily') ? Number(data.get('daily')) : null,
            monthlyBudgetUsd: data.get('budget') ? Number(data.get('budget')) : null,
            allowedModels: inherit
              ? null
              : (data.get('models') as string)
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
          });
        }}
      >
        <div className="row">
          <label>
            <input type="checkbox" name="entitled" defaultChecked={org.entitled} /> Enable organization access
          </label>
          <label>
            <input type="checkbox" name="funding" defaultChecked={org.platformFunding} /> Allow platform funding
          </label>
          <label>
            <input type="checkbox" name="retrieval" defaultChecked={org.retrieval} /> Allow knowledge retrieval
          </label>
        </div>
        <div className="form-grid">
          <Field label="Daily requests" hint="Across all products, UTC. Leave blank for no cap.">
            <input
              type="number"
              className="input"
              min="0"
              max="1000000000"
              name="daily"
              defaultValue={org.dailyRequests ?? ''}
            />
          </Field>
          <Field label="Monthly budget (USD)" hint="For reporting only. Leave blank for no budget.">
            <input type="number" className="input" min="0" name="budget" defaultValue={org.monthlyBudgetUsd ?? ''} />
          </Field>
        </div>
        <label>
          <input type="checkbox" checked={inherit} onChange={(e) => setInherit(e.target.checked)} /> Inherit the model
          catalog
        </label>
        {!inherit && (
          <Field label="Allowed models" hint="Separate model IDs with commas. An empty list blocks every model.">
            <input className="input" name="models" defaultValue={org.allowedModels?.join(', ') ?? ''} />
          </Field>
        )}
        <div className="row">
          <button type="submit" className="btn primary" disabled={command.pending}>
            Save policy
          </button>
          <span className="small muted">Revision {org.policyRevision}</span>
        </div>
        {!confirm && <ErrorState error={command.error} onRetry={reload} />}
      </form>
    </Card>
  );
}

export function Team() {
  const { client } = useSignedInAdmin();
  const team = useLoad(() => client.team(), [client]);
  const command = useCommand('/team', team.reload);
  return (
    <Page title="Team" subtitle={client.organizationId}>
      <div className="stack">
        {team.loading && <Loading />}
        <ErrorState error={team.error} onRetry={team.reload} />
        {team.data && (
          <>
            <Members org={client.organizationId!} members={team.data.members} reload={team.reload} />
            <Card
              title="Pending invitations"
              hint="Each pending invitation reserves one seat until it expires or is cancelled."
            >
              {team.data.invitations.length === 0 && <span className="muted">No pending invitations</span>}
              {team.data.invitations.map((i) => (
                <div key={i.id} className="list-item">
                  <span className="grow">
                    {i.adminId} · {i.role} · Expires {dateTime(i.expiresAt)}
                  </span>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={command.pending}
                    onClick={() => void command.submit({ action: 'cancel', id: i.id })}
                  >
                    Cancel invitation
                  </button>
                </div>
              ))}
              <ErrorState error={command.error} />
            </Card>
          </>
        )}
      </div>
    </Page>
  );
}

function Members({
  org,
  members,
  reload,
  operator = false,
}: {
  org: string;
  members: (Membership & { username?: string })[];
  reload: () => void;
  operator?: boolean;
}) {
  const { info, refresh } = useSignedInAdmin();
  const command = useCommand(operator ? '/organizations' : '/team', reload);
  const [id, setId] = useState('');
  const [role, setRole] = useState<OrganizationRole>('viewer');
  const [change, setChange] = useState<{ member: Membership & { username?: string }; role: OrganizationRole | null }>();
  const owner = operator || members.some((m) => m.adminId === info.admin.id && m.role === 'owner');
  const roles: OrganizationRole[] = owner ? ['viewer', 'admin', 'owner'] : ['viewer', 'admin'];
  const scope = operator ? { organizationId: org } : {};
  return (
    <Card
      title="Members"
      hint={
        operator
          ? 'Use the account ID shown under Users for an active member account.'
          : 'To transfer ownership, promote a member to owner before stepping down.'
      }
    >
      <div className="stack">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const action = e.nativeEvent.submitter?.getAttribute('value') === 'invite' ? 'invite' : 'membership';
            void command.submit({ ...scope, action, adminId: id, role }, () => {
              setId('');
              setRole('viewer');
            });
          }}
        >
          <Field label="Member account ID">
            <input required className="input mono" value={id} onChange={(e) => setId(e.target.value.trim())} />
          </Field>
          <Field label="Organization role">
            <select className="select" value={role} onChange={(e) => setRole(e.target.value as OrganizationRole)}>
              {roles.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </Field>
          <button
            type="submit"
            value="membership"
            className="btn primary"
            disabled={!id || command.pending || members.some((m) => m.adminId === id)}
          >
            Add member
          </button>
          {!operator && role !== 'owner' && (
            <button type="submit" value="invite" className="btn" disabled={!id || command.pending}>
              Invite member
            </button>
          )}
        </form>
        {!change && <ErrorState error={command.error} />}
        {members.map((m) => {
          const name = m.username ?? m.adminId;
          const locked =
            m.role === 'owner' && (!owner || members.filter((other) => other.role === 'owner').length === 1);
          return (
            <div className="list-item" key={m.adminId}>
              <span className="grow mono">{name}</span>
              <select
                className="select"
                aria-label={'Role for ' + name}
                style={{ maxWidth: 140 }}
                disabled={locked || command.pending}
                value={m.role}
                onChange={(e) => setChange({ member: m, role: e.target.value as OrganizationRole })}
              >
                {(m.role === 'owner' && !owner ? ['owner'] : roles).map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
              <button
                type="button"
                disabled={locked || command.pending}
                className="btn sm"
                onClick={() => setChange({ member: m, role: null })}
              >
                Remove
              </button>
            </div>
          );
        })}
        {change && (
          <Confirm
            title={change.role ? 'Change organization role?' : 'Remove member?'}
            confirmLabel={change.role ? 'Change role' : 'Remove'}
            danger={!change.role}
            pending={command.pending}
            error={command.error}
            onClose={() => setChange(undefined)}
            onConfirm={() =>
              void command.submit(
                { ...scope, action: 'membership', adminId: change.member.adminId, role: change.role },
                () => {
                  setChange(undefined);
                  if (change.member.adminId === info.admin.id) void refresh();
                },
              )
            }
          >
            {change.member.username ?? change.member.adminId}{' '}
            {change.role ? 'will become ' + change.role + ' in ' : 'will lose membership in '}
            {org}. Independent product grants remain in effect.
          </Confirm>
        )}
      </div>
    </Card>
  );
}

export function Invitations() {
  const { client, selectOrganization } = useSignedInAdmin();
  const invites = useLoad(() => client.invitations(), [client]);
  const command = useCommand('/auth/invitations', invites.reload);
  if (invites.error) return <ErrorState error={invites.error} onRetry={invites.reload} />;
  if (!invites.data?.invitations.length) return null;
  return (
    <Card title="Organization invitations">
      {invites.data.invitations.map((i) => (
        <div key={i.id} className="list-item">
          <span className="grow">
            {i.organizationId} · {i.role} · Expires {dateTime(i.expiresAt)}
          </span>
          <button
            className="btn"
            type="button"
            disabled={command.pending}
            onClick={() => void command.submit({ id: i.id }, () => selectOrganization?.(i.organizationId))}
          >
            Accept invitation
          </button>
        </div>
      ))}
      <ErrorState error={command.error} />
    </Card>
  );
}
