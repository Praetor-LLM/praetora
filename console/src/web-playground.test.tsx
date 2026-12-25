import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { endpoints } from './api/endpoints';
import { App } from './App';
import { deriveRole } from './lib/roles';
import { fakeAdmin } from './test/admin-fake';
import { DEMO_PERSONAS, DemoApi, DemoStore } from './test/demo-api';

// web.search, web.fetch and web.answer in the AI Playground (ADR 0032).
async function open(capability: string, store = new DemoStore()) {
  const persona = DEMO_PERSONAS.find((p) => p.id === 'product-admin')!;
  const api = new DemoApi(persona, persona.defaultClaims, store, 0);
  const context = await endpoints.context(api);
  window.location.hash = '#/p/demo-product/playground';
  await act(async () => {
    render(
      <App
        initialSession={{ api, productId: 'demo-product', context, role: deriveRole(context) }}
        adminClient={fakeAdmin({ stage: 'active' }).client}
      />,
    );
  });
  await waitFor(() => expect(screen.queryAllByLabelText('Loading')).toHaveLength(0));
  await click(await screen.findByRole('button', { name: capability }));
  return api;
}

async function click(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el);
  });
}

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

// jsdom has no scrolling.
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '';
});

describe('web capabilities in the Playground', () => {
  it('searches with filters and shows the results and what the provider ignored', async () => {
    await open('web.search');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Search' }).disabled).toBe(true);
    type('Query', 'refund policy');
    type('Only these domains', 'example.com, example.net');
    type('Language', 'EN');
    await click(screen.getByRole('button', { name: 'Search' }));
    const link = await screen.findByRole('link', { name: 'Refund policy' });
    expect(link.getAttribute('href')).toBe('https://www.example.com/refunds');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.queryByText('Member refunds')).toBeNull();
    expect(screen.getByText(/could not apply: language/)).toBeTruthy();
  });

  it('fetches pages, reports unreadable ones and never links an unsafe address', async () => {
    const api = await open('web.fetch');
    type('URLs', 'https://www.example.com/refunds\n\nhttps://members.example.org/refunds');
    await click(screen.getByRole('button', { name: 'Fetch' }));
    expect(await screen.findByText(/Refunds are paid within 14 days/)).toBeTruthy();
    expect(screen.getByText('login required')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Contact' })).toBeTruthy();
    expect(screen.getByText('Unsafe').closest('a')).toBeNull();

    // The ledger row shows what the request did.
    const { requests } = await endpoints.usageRequests(api);
    expect(requests[0]).toMatchObject({ capability: { id: 'web.fetch' }, units: { pages: 2, pages_ok: 1 } });
  });

  it('answers a question with its quoted source and the pages tried', async () => {
    await open('web.answer');
    type('Question', 'x'.repeat(401));
    expect(screen.getByText(/Add a search query/)).toBeTruthy();
    type('Question', 'How long do refunds take?');
    await click(screen.getByRole('button', { name: 'Answer' }));
    await click(await screen.findByRole('button', { name: 'Source 1' }));
    expect(document.getElementById('web-ref-1')?.className).toContain('focus');
    expect(screen.getByText('Refunds are paid within 14 days.')).toBeTruthy();
    expect(screen.getByText(/login required/)).toBeTruthy();
  });

  it('shows the API error when search is refused', async () => {
    const store = new DemoStore();
    const api = await open('web.search', store);
    api.request = () => Promise.reject(new Error('No active web search credential is configured'));
    type('Query', 'refunds');
    await click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText(/No active web search credential/)).toBeTruthy();
  });

  it('keeps the text capabilities as they were', async () => {
    await open('web.fetch');
    await click(screen.getByRole('button', { name: 'text.generate' }));
    expect(screen.getByLabelText('Message 1 content')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Invoke' })).toBeTruthy();
  });
});
