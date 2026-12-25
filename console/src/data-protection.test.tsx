import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { endpoints } from './api/endpoints';
import { App } from './App';
import { deriveRole } from './lib/roles';
import { type Session } from './session';
import { fakeAdmin } from './test/admin-fake';
import { DEMO_PERSONAS, DemoApi, DemoStore } from './test/demo-api';

// Console controls for personal data mode, zero retention attestation, PII redaction, files,
// reasoning and streaming, rendered against the in-memory tenant API fake.
async function session(store: DemoStore, personaId = 'product-admin'): Promise<Session> {
  const persona = DEMO_PERSONAS.find((p) => p.id === personaId)!;
  const api = new DemoApi(persona, persona.defaultClaims, store, 0);
  const context = await endpoints.context(api);
  return { api, productId: 'demo-product', context, role: deriveRole(context) };
}

async function renderAt(path: string, s: Session) {
  window.location.hash = `#/p/demo-product${path}`;
  await act(async () => {
    render(<App initialSession={s} adminClient={fakeAdmin({ stage: 'active' }).client} />);
  });
  await waitFor(() => expect(screen.queryAllByLabelText('Loading')).toHaveLength(0));
}

async function click(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el);
  });
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '';
});

describe('Models › Data protection', () => {
  it('edits personal data mode and the redaction policy, and the model policy editor keeps them', async () => {
    const store = new DemoStore();
    const s = await session(store);
    await renderAt('/models', s);
    await click(screen.getByRole('tab', { name: 'Data protection' }));
    expect(await screen.findByText('Enabled')).toBeTruthy();

    await click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    await click(within(dialog).getByRole('button', { name: 'required' }));
    await click(within(dialog).getByRole('button', { name: 'German' }));
    await click(within(dialog).getByRole('button', { name: /Add pattern/ }));
    fireEvent.change(within(dialog).getByLabelText('Pattern 1 name'), { target: { value: 'APP_REF' } });
    fireEvent.change(within(dialog).getByLabelText('Pattern 1 expression'), { target: { value: 'APP-\\d{6}' } });
    await click(within(dialog).getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    let view = await endpoints.modelPolicy(s.api);
    expect(view.effective.redaction).toMatchObject({
      mode: 'required',
      language: 'de',
      customPatterns: [{ name: 'APP_REF', pattern: 'APP-\\d{6}', score: 0.6 }],
    });

    // Saving the model policy (a whole-policy PUT) must not reset the data protection settings.
    await click(screen.getByRole('button', { name: /Edit product policy/ }));
    await click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save policy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    view = await endpoints.modelPolicy(s.api);
    expect(view.effective.personalDataMode).toBe(true);
    expect(view.effective.redaction.mode).toBe('required');
  });

  it('shares the product key for selected providers only', async () => {
    const s = await session(new DemoStore());
    await renderAt('/models', s);
    await click(await screen.findByRole('button', { name: /Edit product policy/ }));
    const dialog = await screen.findByRole('dialog');
    for (const name of ['OpenAI', 'Anthropic', 'Google', 'Mistral', 'Tavily (web search)']) {
      await click(within(dialog).getByRole('button', { name: new RegExp(`^${name.replace(/[()]/g, '\\$&')}`) }));
    }
    await click(within(dialog).getByRole('button', { name: 'Save policy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await endpoints.modelPolicy(s.api)).policy?.fallbackProviders).toEqual(['brave']);
    const acme = s.api.withClaims({ customerTenantId: 'acme' });
    expect((await endpoints.modelPolicy(acme)).effective.fallbackProviders).toEqual(['brave']);
  });

  it('shows the inherited settings read-only at customer level', async () => {
    const store = new DemoStore();
    const s = await session(store);
    const acme = { ...s, api: s.api.withClaims({ customerTenantId: 'acme' }) };
    acme.context = await endpoints.context(acme.api);
    await renderAt('/models', acme);
    await click(screen.getByRole('tab', { name: 'Data protection' }));
    expect(await screen.findByText(/set on the product policy only/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });
});

describe('Credentials › zero data retention', () => {
  it('attests only after the statement is ticked, and can revoke', async () => {
    const store = new DemoStore();
    await renderAt('/credentials', await session(store));
    const attest = screen.getAllByRole('button', { name: /Attest zero retention/ })[0]!;
    await click(attest);
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Attest' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await click(within(dialog).getByRole('checkbox'));
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    await click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(store.audit.some((e) => e.value.action === 'credential.zero_retention_attested')).toBe(true);

    await click(screen.getAllByRole('button', { name: 'Revoke attestation' })[0]!);
    await click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke attestation' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(store.audit.some((e) => e.value.action === 'credential.zero_retention_revoked')).toBe(true);
  });

  it('warns that rotation clears an attestation', async () => {
    const store = new DemoStore();
    await renderAt('/credentials', await session(store));
    // The seeded Anthropic product credential is attested.
    const card = screen.getByText('Anthropic').closest('.card') as HTMLElement;
    await click(within(card).getByRole('button', { name: /Rotate/ }));
    expect(await screen.findByText(/Rotating clears the zero data retention attestation/)).toBeTruthy();
  });
});

describe('Playground data protection, reasoning, files and streaming', () => {
  it('sends personal data, reasoning and redaction options and shows the redaction summary', async () => {
    const store = new DemoStore();
    await renderAt('/playground', await session(store));
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), {
      target: { value: 'anthropic/claude-haiku-5-5' },
    });
    fireEvent.change(screen.getByLabelText('Message 2 content'), {
      target: { value: 'Write to Jane Doe at jane@example.com' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Reasoning effort' }), { target: { value: 'medium' } });
    await click(screen.getByRole('checkbox', { name: /contains personal data/ }));
    await click(screen.getByRole('button', { name: 'Redact' }));
    await click(screen.getByRole('checkbox', { name: /original values back/ }));
    await click(screen.getByRole('button', { name: 'Invoke' }));

    expect(await screen.findByText('PII redacted')).toBeTruthy();
    expect(screen.getByText('EMAIL × 1')).toBeTruthy();
    expect(screen.getByText('PERSON × 1')).toBeTruthy();
    const [latest] = store.ledger;
    expect(latest).toMatchObject({ personalData: true, redaction: { entities: { EMAIL: 1, PERSON: 1 } } });
    expect(latest!.usage.reasoningTokens).toBe(256);
  });

  it('reports a policy refusal for personal data on an unattested credential', async () => {
    await renderAt('/playground', await session(new DemoStore()));
    await click(screen.getByRole('checkbox', { name: /contains personal data/ }));
    await click(screen.getByRole('button', { name: 'Invoke' }));
    expect(await screen.findByText(/has no zero data retention attestation/)).toBeTruthy();
  });

  it('attaches a PDF as a document part and turns streaming off while files are attached', async () => {
    const store = new DemoStore();
    await renderAt('/playground', await session(store));
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), {
      target: { value: 'anthropic/claude-sonnet-5-5' },
    });
    const file = new File(['%PDF-1.4 test'], 'letter.pdf', { type: 'application/pdf' });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Attach files to message 2'), { target: { files: [file] } });
    });
    expect(await screen.findByText(/letter\.pdf/)).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /Stream the response/ }).disabled).toBe(true);
    await click(screen.getByRole('button', { name: 'Invoke' }));
    expect(await screen.findByText(/with 1 attached file/)).toBeTruthy();

    await click(screen.getByRole('button', { name: 'Remove letter.pdf' }));
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /Stream the response/ }).disabled).toBe(false);
  });

  it('streams the response', async () => {
    await renderAt('/playground', await session(new DemoStore()));
    await click(screen.getByRole('checkbox', { name: /Stream the response/ }));
    await click(screen.getByRole('button', { name: 'Stream' }));
    await waitFor(() => expect(screen.getByText(/Demo response from openai\/gpt-4o-mini/)).toBeTruthy());
    expect(screen.getByText('1 attempt(s)')).toBeTruthy();
  });
});
