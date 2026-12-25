import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App, AdminClient, organizationConsole } from './host-v1';
import { fakeAdmin } from './test/admin-fake';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

function setup(operator = false) {
  const auth = fakeAdmin({ stage: 'active', role: operator ? 'owner' : 'member' });
  const memberships = [
    { organizationId: 'north', role: 'owner' },
    { organizationId: 'south', role: 'viewer' },
  ];
  const organizations = [
    {
      id: 'default',
      status: 'active',
      policyRevision: 1,
      entitled: true,
      platformFunding: true,
      retrieval: true,
      allowedModels: null,
      dailyRequests: null,
      monthlyBudgetUsd: null,
    },
  ];
  const writes: unknown[] = [];
  const transport: typeof fetch = async (input, init) => {
    const path = (typeof input === 'string' ? input : '').replace('/v1/admin', '');
    const org = new Headers(init?.headers).get('x-praetor-organization');
    if (auth.state.stage === null) return auth.fetchImpl(input, init);
    if (path === '/auth/memberships') return Response.json({ memberships });
    if (path === '/team/products') return Response.json({ products: [] });
    if (path === '/auth/invitations') return Response.json({ invitations: [] });
    if (path === '/organizations' || path === '/team') {
      if (init?.method === 'POST') {
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, string>;
        writes.push({ org, ...body });
        if (body.action === 'create') organizations.push({ ...organizations[0]!, id: body.organizationId! });
        return Response.json({ ok: true });
      }
      if (path === '/organizations') return Response.json({ organizations, memberships: [] });
      if (!memberships.some((m) => m.organizationId === org))
        return Response.json({ error: { code: 'admin_forbidden', message: 'Denied' } }, { status: 403 });
      return Response.json({
        members: [
          { adminId: '00000000-0000-4000-8000-000000000001', username: 'only-in-' + String(org), role: 'owner' },
        ],
        invitations: [],
      });
    }
    return auth.fetchImpl(input, init);
  };
  return { transport, auth, memberships, writes };
}

it('creates and configures an organization, delegates membership and applies a hold', async () => {
  const { transport, writes } = setup(true);
  window.location.hash = '#/platform/organizations';
  render(<App adminClient={new AdminClient(transport)} />);
  fireEvent.change(await screen.findByLabelText('Organization ID'), { target: { value: 'research' } });
  fireEvent.click(screen.getByText('Create organization'));
  await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>('Select organization').value).toBe('research'));
  fireEvent.change(screen.getByLabelText('Daily requests'), { target: { value: '500' } });
  fireEvent.click(screen.getByText('Save policy'));
  await waitFor(() =>
    expect(writes[1]).toMatchObject({
      action: 'policy',
      organizationId: 'research',
      expectedRevision: 1,
      dailyRequests: 500,
    }),
  );
  fireEvent.change(screen.getByLabelText('Member account ID'), { target: { value: 'example' } });
  fireEvent.change(screen.getByLabelText('Organization role'), { target: { value: 'owner' } });
  fireEvent.click(screen.getByText('Add member'));
  await waitFor(() =>
    expect(writes[2]).toMatchObject({
      action: 'membership',
      organizationId: 'research',
      adminId: 'example',
      role: 'owner',
    }),
  );
  fireEvent.click(screen.getByText('Suspend organization'));
  fireEvent.click(await screen.findByRole('button', { name: 'Suspend' }));
  await waitFor(() =>
    expect(writes[3]).toMatchObject({ action: 'status', organizationId: 'research', status: 'suspended' }),
  );
});

it('switches standalone authority, clears drafts and rejects revoked selection without rendering old content', async () => {
  const { transport, memberships, writes } = setup();
  render(<App adminClient={new AdminClient(transport)} />);
  const select = async (id: string) => {
    await screen.findByText(new RegExp('^' + id + ' · '));
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: id } });
  };
  await select('north');
  fireEvent.click(await screen.findByRole('link', { name: 'Team' }));
  await screen.findByText('only-in-north');
  fireEvent.change(screen.getByLabelText('Member account ID'), { target: { value: 'test-member' } });
  fireEvent.click(screen.getByText('Invite member'));
  await waitFor(() =>
    expect(writes[0]).toMatchObject({ org: 'north', action: 'invite', adminId: 'test-member', role: 'viewer' }),
  );
  fireEvent.change(screen.getByLabelText('Member account ID'), { target: { value: 'discard' } });
  await select('south');
  await screen.findByText('south', { selector: 'strong' });
  expect(screen.queryByText('only-in-north')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Team' })).toBeNull();
  expect(screen.queryByDisplayValue('discard')).toBeNull();
  // Revoke only once the stale option is on screen: a reload after revocation would drop it.
  await screen.findByText(/^north · /);
  memberships.shift();
  fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'north' } });
  await screen.findByText('Organization access unavailable');
  expect(screen.queryByText('south', { selector: 'strong' })).toBeNull();
});

it('isolates the embedded console from installation controls and clears it on session expiry', async () => {
  const { transport, auth } = setup();
  const expired = vi.fn();
  const current = organizationConsole('north', transport);
  window.location.hash = '#/platform/team';
  render(<App adminClient={current.client} onSessionExpired={expired} />);
  await screen.findByText('only-in-north');
  for (const label of ['Organizations', 'Audit trail', 'My security', 'Users'])
    expect(screen.queryByRole('link', { name: label })).toBeNull();
  expect(screen.queryByLabelText('Organization')).toBeNull();
  auth.state.stage = null;
  fireEvent.click(screen.getByRole('link', { name: 'Products' }));
  await screen.findByText('Session expired');
  expect(expired).toHaveBeenCalled();
  expect(screen.queryByText('only-in-north')).toBeNull();
  current.dispose();
});

it('aborts old requests even if the transport ignores abort signals', async () => {
  const { transport } = setup();
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  const first = organizationConsole('north', (url, init) =>
    typeof url === 'string' && url.endsWith('/team') ? promise : transport(url, init),
  );
  window.location.hash = '#/platform/team';
  const view = render(<App adminClient={first.client} />);
  await screen.findByRole('heading', { name: 'Team' });
  first.dispose();
  const next = organizationConsole('south', transport);
  view.rerender(<App adminClient={next.client} />);
  await screen.findByText('south', { selector: 'strong' });
  await act(async () => {
    resolve(Response.json({ members: [{ username: 'late-data' }], invitations: [] }));
    await promise;
  });
  expect(screen.queryByText('late-data')).toBeNull();
  next.dispose();
});

it('applies organization and report filters to both audit and usage, including export', async () => {
  const { transport } = setup();
  const calls: URL[] = [];
  const current = organizationConsole('north', async (input, init) => {
    if (typeof input !== 'string' || !input.includes('/reports/')) return transport(input, init);
    expect(new Headers(init?.headers).get('x-praetor-organization')).toBe('north');
    const request = new URL(input, 'http://example.test');
    calls.push(request);
    if (request.pathname.endsWith('/export'))
      return Response.json({ error: { code: 'admin_forbidden', message: 'Denied' } }, { status: 403 });
    if (request.pathname.endsWith('/audit'))
      return Response.json({
        events: [{ eventId: '1', action: 'organization.invite', outcome: 'success' }],
        nextCursor: null,
      });
    return Response.json({
      groupBy: request.searchParams.get('groupBy'),
      totals: [],
      previous: [],
      groups: [],
      nextCursor: null,
      monthlyBudgetUsd: 15,
      remainingUsd: null,
      forecastUsd: null,
    });
  });
  window.location.hash = '#/platform/reports';
  render(<App adminClient={current.client} />);
  await screen.findByText('organization.invite');
  fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'payer' } });
  fireEvent.change(screen.getByLabelText('Product ID'), { target: { value: 'sample' } });
  fireEvent.click(screen.getByText('Apply filters'));
  await screen.findByText('By payer');
  fireEvent.click(screen.getByText('Export usage'));
  await screen.findByText('Organization access unavailable');
  expect(
    calls
      .filter((url) => url.searchParams.get('productId') === 'sample' && url.searchParams.get('groupBy') === 'payer')
      .map((url) => url.pathname),
  ).toEqual(['/v1/admin/reports/overview', '/v1/admin/reports/audit', '/v1/admin/reports/export']);
  expect(screen.queryByText('organization.invite')).toBeNull();
  current.dispose();
});
