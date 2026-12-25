import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AdminClient } from './api/admin';
import { App } from './App';
import { fakeAdmin } from './test/admin-fake';

async function renderAt(path: string, client: AdminClient) {
  window.location.hash = `#${path}`;
  await act(async () => {
    render(<App adminClient={client} />);
  });
}

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('platform administrator console', () => {
  it('starts one authenticator enrollment per visit even when Strict Mode replays effects', async () => {
    const { client } = fakeAdmin({ stage: 'mfa_enrollment' });
    const start = vi.spyOn(client, 'startEnrollment').mockResolvedValue({
      secret: 'TESTONLY',
      otpauthUri: 'otpauth://totp/example?secret=TESTONLY',
    });
    window.location.hash = '#/signin';
    for (const visit of [1, 2]) {
      const view = render(
        <StrictMode>
          <App adminClient={client} />
        </StrictMode>,
      );
      expect(await screen.findByRole('img', { name: 'Authenticator setup QR code' })).toBeTruthy();
      expect(start).toHaveBeenCalledTimes(visit);
      view.unmount();
    }
  });

  it('signs in with a password, then an authenticator code, and lands on the platform', async () => {
    const fake = fakeAdmin();
    await renderAt('/signin', fake.client);
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'rana' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-password' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    });
    expect(await screen.findByText('Invalid username or password')).toBeTruthy();
    // The password field is cleared after every attempt.
    expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('');

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'right-password' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    });
    const code = await screen.findByLabelText('Authenticator code');
    fireEvent.change(code, { target: { value: '123456' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Home' })).toBeTruthy();
    const nav = screen.getByRole('complementary', { name: 'Main navigation' });
    expect(nav.textContent).toContain('Users');
    expect(nav.textContent).toContain('Audit trail');
  });

  it('sends the client header on every request and the anti-CSRF token on changes, with same-origin cookies', async () => {
    const fake = fakeAdmin({ stage: 'active' });
    await renderAt('/platform', fake.client);
    await screen.findByRole('heading', { level: 1, name: 'Home' });
    expect(fake.state.requests.every((r) => r.headers['x-praetor-admin'] === '1')).toBe(true);
    const init = fake.fetchImpl.mock.calls[0]![1] as RequestInit;
    expect(init.credentials).toBe('same-origin');
    expect(init.cache).toBe('no-store');
    // No Authorization header: administrators never use bearer tokens.
    expect(fake.state.requests.some((r) => 'Authorization' in r.headers || 'authorization' in r.headers)).toBe(false);
  });

  it('asks for a fresh authenticator code when the API requires step-up, then retries', async () => {
    const fake = fakeAdmin({ stage: 'active', stepUpFresh: false });
    await renderAt('/platform/admins', fake.client);
    fireEvent.click(await screen.findByRole('button', { name: /Add user/ }));
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'new.person' } });
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'New Person' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create user' }));
    });
    const stepUp = await screen.findByRole('dialog', { name: "Confirm it's you" });
    expect(stepUp).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '654321' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    });
    expect(await screen.findByText('TempPassTempPassTempPass')).toBeTruthy();
    const posts = fake.state.requests.filter((r) => r.method === 'POST' && r.path === '/admins');
    expect(posts).toHaveLength(2);
    expect(posts.every((r) => r.headers['x-csrf-token'] === 'csrf-1')).toBe(true);
  });

  it('hides what a viewer cannot change and what an operator cannot see', async () => {
    const viewer = fakeAdmin({ stage: 'active', role: 'viewer' });
    await renderAt('/platform/admins', viewer.client);
    await screen.findByText('Nadia');
    expect(screen.queryByRole('button', { name: /Add user/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    cleanup();

    const operator = fakeAdmin({ stage: 'active', role: 'operator' });
    await renderAt('/platform', operator.client);
    await screen.findByRole('heading', { level: 1, name: 'Home' });
    const nav = screen.getByRole('complementary', { name: 'Main navigation' });
    expect(nav.textContent).toContain('Products');
    expect(nav.textContent).not.toContain('Users');
    expect(nav.textContent).not.toContain('Audit trail');
  });

  it('renders the platform pages for an owner', async () => {
    for (const [path, title] of [
      ['/platform', 'Home'],
      ['/platform/products', 'Products'],
      ['/platform/products/acme-app', 'acme-app'],
      ['/platform/admins', 'Users'],
      ['/platform/audit', 'Audit trail'],
      ['/platform/security', 'My security'],
      ['/platform/runbooks', 'Runbooks'],
    ] as const) {
      const fake = fakeAdmin({ stage: 'active' });
      await renderAt(path, fake.client);
      expect(await screen.findByRole('heading', { level: 1, name: title })).toBeTruthy();
      await waitFor(() => expect(screen.queryAllByLabelText('Loading')).toHaveLength(0));
      expect(screen.queryByRole('alert')).toBeNull();
      cleanup();
    }
  });

  it('keeps unfinished sign-ins out of platform pages', async () => {
    const fake = fakeAdmin({ stage: 'mfa' });
    await renderAt('/platform/admins', fake.client);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(await screen.findByLabelText('Authenticator code')).toBeTruthy();
  });

  it('opens a product console with the session, never with an API key', async () => {
    const fake = fakeAdmin({ stage: 'active' });
    await renderAt('/platform', fake.client);
    fireEvent.click(await screen.findByRole('link', { name: /acme-app/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeTruthy();
    const tenantCalls = fake.state.requests.filter((r) => r.path === '/v1/context');
    expect(tenantCalls.length).toBeGreaterThan(0);
    for (const call of tenantCalls) {
      expect(call.headers['x-praetor-product']).toBe('acme-app');
      expect(call.headers['Authorization']).toBeUndefined();
    }
    const nav = screen.getByRole('complementary', { name: 'Main navigation' });
    expect(nav.textContent).toContain('Product · acme-app');
    expect(nav.textContent).toContain('Credentials');
  });

  it('opens a single-customer grant directly without requesting product-level data', async () => {
    const fake = fakeAdmin({ stage: 'active', role: 'member', customers: ['north'] });
    await renderAt('/p/acme-app/access', fake.client);
    expect(await screen.findByText('north', { selector: 'dd' })).toBeTruthy();
    expect(
      fake.state.requests.filter((r) => r.path === '/v1/context').map((r) => r.headers['x-customer-tenant-id']),
    ).toEqual(['north']);
  });

  it('waits for an explicit choice when a grant covers several customers', async () => {
    const fake = fakeAdmin({ stage: 'active', role: 'member', customers: ['north', 'south'] });
    await renderAt('/platform', fake.client);
    fireEvent.click(await screen.findByRole('link', { name: /acme-app/ }));
    const choice = await screen.findByRole('button', { name: 'south' });
    expect(fake.state.requests.some((r) => r.path === '/v1/context')).toBe(false);
    fireEvent.click(choice);
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeTruthy();
    expect(fake.state.requests.find((r) => r.path === '/v1/context')?.headers['x-customer-tenant-id']).toBe('south');
  });

  it('clears the previous product when a different account signs in', async () => {
    const fake = fakeAdmin({ stage: 'active' });
    await renderAt('/p/acme-app/access', fake.client);
    await screen.findByRole('heading', { level: 1, name: 'My access' });
    fireEvent.click(screen.getByTitle('Sign out'));
    const username = await screen.findByLabelText('Username');
    fake.state.role = 'member';
    fireEvent.change(username, { target: { value: 'member' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'right-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.change(await screen.findByLabelText('Authenticator code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('No product consoles yet')).toBeTruthy();
    expect(screen.queryByText('Switch customer')).toBeNull();
    expect(screen.queryByText('acme-app')).toBeNull();
  });

  it('shows members only the products they were given, and refuses others', async () => {
    const fake = fakeAdmin({ stage: 'active', role: 'member' });
    await renderAt('/platform', fake.client);
    expect(await screen.findByText('No product consoles yet')).toBeTruthy();
    const nav = screen.getByRole('complementary', { name: 'Main navigation' });
    expect(nav.textContent).not.toContain('Products');
    cleanup();
    await renderAt('/p/acme-app', fakeAdmin({ stage: 'active', role: 'member' }).client);
    expect(await screen.findByText('You do not have access to this product console')).toBeTruthy();
  });

  it('renders the repository docs for every signed-in user, with working links between documents', async () => {
    const fake = fakeAdmin({ stage: 'active', role: 'member' });
    await renderAt('/docs', fake.client);
    const nav = screen.getByRole('complementary', { name: 'Main navigation' });
    expect(nav.textContent).toContain('Docs');
    expect(await screen.findByRole('heading', { level: 2, name: 'Praetor LLM documentation' })).toBeTruthy();
    const docsNav = screen.getByRole('navigation', { name: 'Documentation' });
    expect(docsNav.textContent).toContain('Quickstart');

    await act(async () => {
      fireEvent.click(within(docsNav).getByRole('link', { name: 'Bring your own key (BYOK)' }));
    });
    expect(await screen.findByRole('heading', { level: 2, name: 'Bring your own key (BYOK)' })).toBeTruthy();
    expect(window.location.hash).toBe('#/docs/guides/byok-credentials.md');
    // Tables, alerts and code render as elements, not as raw Markdown.
    const article = screen.getByRole('article');
    expect(article.querySelector('table')).not.toBeNull();
    expect(article.querySelector('.md-alert')).not.toBeNull();
    expect(article.querySelector('pre code')).not.toBeNull();
    expect(article.textContent).not.toContain('| ---');

    // A link to another document opens it in the console.
    await act(async () => {
      fireEvent.click(within(article).getAllByRole('link', { name: 'Model policy' })[0]!);
    });
    expect(await screen.findByRole('heading', { level: 2, name: 'Model policy' })).toBeTruthy();
    // Docs are static files: opening them calls no API besides the session check.
    expect(fake.state.requests.every((r) => r.path.startsWith('/auth/'))).toBe(true);
  });

  it('shows a not-found state for documents that do not exist', async () => {
    await renderAt('/docs/nope.md', fakeAdmin({ stage: 'active' }).client);
    expect(await screen.findByText('Document not found')).toBeTruthy();
  });
});
