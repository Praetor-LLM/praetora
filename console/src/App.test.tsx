import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { endpoints } from './api/endpoints';
import { App } from './App';
import { deriveRole } from './lib/roles';
import { type Session } from './session';
import { fakeAdmin } from './test/admin-fake';
import { DEMO_PERSONAS, DemoApi, DemoStore } from './test/demo-api';

// Product console pages, rendered against the in-memory tenant API fake. The product is
// "demo-product"; the signed-in user comes from the admin fake.
async function productSession(personaId: string): Promise<Session> {
  const persona = DEMO_PERSONAS.find((p) => p.id === personaId)!;
  const api = new DemoApi(persona, persona.defaultClaims, new DemoStore(), 0);
  const context = await endpoints.context(api);
  return { api, productId: 'demo-product', context, role: deriveRole(context) };
}

async function renderAt(path: string, session: Session | null, stage: 'active' | null = 'active') {
  window.location.hash = `#${path}`;
  await act(async () => {
    render(<App initialSession={session} adminClient={fakeAdmin({ stage }).client} />);
  });
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '';
});

const ROUTES: [string, string][] = [
  ['', 'Overview'],
  ['/playground', 'AI Playground'],
  ['/prompts', 'Prompts'],
  ['/knowledge', 'Knowledge'],
  ['/jobs', 'Jobs'],
  ['/models', 'Models & policy'],
  ['/credentials', 'Credentials'],
  ['/usage', 'Usage'],
  ['/quotas', 'Quotas'],
  ['/billing', 'Billing policy'],
  ['/audit', 'Audit log'],
  ['/access', 'My access'],
];

describe('product console routes', () => {
  it.each(ROUTES)('renders /p/demo-product%s with full access', async (path, title) => {
    await renderAt(`/p/demo-product${path}`, await productSession('product-admin'));
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeTruthy();
    await waitFor(() => expect(screen.queryAllByLabelText('Loading')).toHaveLength(0));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('discards the Playground draft when changing customers', async () => {
    await renderAt('/p/demo-product/playground', await productSession('product-admin'));
    const draft = () => screen.getByLabelText<HTMLTextAreaElement>('Message 1 content');
    fireEvent.change(draft(), { target: { value: 'unsent draft' } });
    expect(draft().value).toBe('unsent draft');
    fireEvent.click(screen.getByTitle('Switch customer'));
    fireEvent.change(screen.getByLabelText('Customer tenant'), { target: { value: 'acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify and switch' }));
    await waitFor(() => expect(screen.getByTitle('Switch customer').textContent).toContain('acme'));
    expect(draft().value).not.toBe('unsent draft');
  });

  it('sends people who are not signed in to sign-in', async () => {
    await renderAt('/p/demo-product/credentials', null, null);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    cleanup();
    await renderAt('/platform/admins', null, null);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });
});

describe('access-based navigation inside a product console', () => {
  it('hides product pages the user cannot use', async () => {
    await renderAt('/p/demo-product', await productSession('developer'));
    const nav = await screen.findByRole('complementary', { name: 'Main navigation' });
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    expect(nav.textContent).toContain('AI Playground');
    expect(nav.textContent).not.toContain('Credentials');
    expect(nav.textContent).not.toContain('Billing policy');
    expect(nav.textContent).not.toContain('Audit log');
  });

  it('shows a notice instead of data when a page is opened without its scope', async () => {
    await renderAt('/p/demo-product/credentials', await productSession('developer'));
    expect(await screen.findByText('Not available with your access')).toBeTruthy();
    expect(screen.getByText('credentials:read')).toBeTruthy();
  });

  it('hides management actions from read-only access', async () => {
    await renderAt('/p/demo-product/credentials', await productSession('finance-audit'));
    await screen.findAllByText(/•••• ••••/);
    expect(screen.queryByRole('button', { name: /Add credential/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Rotate/ })).toBeNull();
  });
});

describe('sign-in', () => {
  it('offers only user sign-in: no API key field and no demo', async () => {
    await renderAt('/signin', null, null);
    expect(await screen.findByLabelText('Username')).toBeTruthy();
    expect(screen.queryByLabelText('Platform API key')).toBeNull();
    expect(screen.queryByRole('button', { name: /Product API key/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /demo/i })).toBeNull();
  });
});
