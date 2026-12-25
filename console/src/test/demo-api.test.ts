import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { DEMO_PERSONAS, DemoApi, DemoStore, sampleFromSchema } from './demo-api';
import { endpoints } from '../api/endpoints';
import { DEFAULT_REDACTION_POLICY, type StreamEvent } from '../api/types';

const persona = (id: string) => DEMO_PERSONAS.find((p) => p.id === id)!;

function demo(id: string, claims = persona(id).defaultClaims, store = new DemoStore()) {
  return new DemoApi(persona(id), claims, store, 0);
}

async function code(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  return err instanceof ApiError ? err.code : 'no error';
}

describe('DemoApi tenant gates', () => {
  it('resolves the product from the persona and validates customer claims', async () => {
    const ctx = await endpoints.context(demo('product-admin', { customerTenantId: 'acme' }));
    expect(ctx.productTenantId).toBe('demo-product');
    expect(ctx.customerTenantId).toBe('acme');
    expect(await code(endpoints.context(demo('product-admin', { customerTenantId: 'nobody' })))).toBe(
      'tenant_context_denied',
    );
    expect(await code(endpoints.context(demo('product-admin', { customerTenantId: 'initech' })))).toBe(
      'tenant_context_denied',
    );
  });

  it('enforces customer allowances: a customer-limited key cannot act for another customer or at product level', async () => {
    expect(await code(endpoints.context(demo('customer-admin', { customerTenantId: 'globex' })))).toBe(
      'tenant_context_denied',
    );
    expect(await code(endpoints.context(demo('customer-admin', {})))).toBe('tenant_context_denied');
    await expect(endpoints.context(demo('customer-admin', { customerTenantId: 'acme-emea' }))).resolves.toBeDefined();
  });

  it('checks route scopes', async () => {
    const dev = demo('developer');
    expect(await code(endpoints.credentials(dev))).toBe('insufficient_scope');
    expect(await code(endpoints.putBillingPolicy(dev, { byokPayer: null, platformManagedPayer: null }))).toBe(
      'insufficient_scope',
    );
    expect(await code(endpoints.auditEvents(demo('developer')))).toBe('insufficient_scope');
    expect(await code(endpoints.invoke(demo('finance-audit'), { capability: 'text.generate' }))).toBe(
      'insufficient_scope',
    );
  });

  it('isolates tenant-owned records by exact owner scope', async () => {
    const store = new DemoStore();
    const acme = demo('product-admin', { customerTenantId: 'acme' }, store);
    const globex = demo('product-admin', { customerTenantId: 'globex' }, store);
    const product = demo('product-admin', {}, store);
    const acmeDocs = (await endpoints.documents(acme)).documents.map((d) => d.documentId);
    const globexDocs = (await endpoints.documents(globex)).documents.map((d) => d.documentId);
    expect(acmeDocs).toContain('acme-handbook');
    expect(globexDocs).not.toContain('acme-handbook');
    expect(await code(endpoints.document(globex, 'acme-handbook'))).toBe('not_found');
    expect(await code(endpoints.deleteDocument(product, 'acme-handbook'))).toBe('not_found');

    const acmeCreds = (await endpoints.credentials(acme)).credentials;
    expect(acmeCreds.every((c) => c.customerTenantId === 'acme')).toBe(true);
    expect(await code(endpoints.disableCredential(globex, acmeCreds[0]!.id))).toBe('not_found');

    const search = await endpoints.query(globex, { query: 'support hours priority', topK: 5 });
    expect(search.chunks.every((c) => c.documentId !== 'acme-handbook')).toBe(true);
  });
});

describe('DemoApi behaviour', () => {
  it('stores only a key hint for credentials and never returns the key', async () => {
    const api = demo('product-admin');
    const created = await endpoints.createCredential(api, { provider: 'google', apiKey: 'sk-test-fake-0000' });
    expect(created.keyHint).toBe('0000');
    const all = JSON.stringify(await endpoints.credentials(api));
    expect(all).not.toContain('sk-test-fake');
    expect(JSON.stringify(api.store)).not.toContain('sk-test-fake');
  });

  it('records invocations in the ledger and rejects duplicate idempotency keys', async () => {
    const api = demo('product-admin');
    const res = await endpoints.invoke(api, {
      capability: 'text.generate',
      input: { messages: [{ role: 'user', content: 'hi' }] },
      idempotencyKey: 'demo-1',
    });
    expect(res.output.type).toBe('text');
    const ledger = await endpoints.usageRequest(api, res.requestId);
    expect(ledger.attempts).toHaveLength(1);
    expect(
      await code(
        endpoints.invoke(api, {
          capability: 'text.generate',
          input: { messages: [{ role: 'user', content: 'hi' }] },
          idempotencyKey: 'demo-1',
        }),
      ),
    ).toBe('ai_duplicate_request');
  });

  it('applies model policy and prompt rules', async () => {
    const api = demo('product-admin');
    expect(
      await code(
        endpoints.invoke(api, {
          capability: 'text.generate',
          model: 'openai/text-embedding-3-large',
          input: { messages: [{ role: 'user', content: 'x' }] },
        }),
      ),
    ).toBe('ai_policy_denied');
    expect(
      await code(
        endpoints.invoke(api, {
          capability: 'text.generate',
          prompt: { name: 'summarize', version: 2, variables: {} },
        }),
      ),
    ).toBe('ai_validation');
    expect(
      await code(
        endpoints.invoke(api, {
          capability: 'text.generate',
          prompt: { name: 'summarize', version: 3, variables: { text: 'x' } },
        }),
      ),
    ).toBe('ai_validation');
    const ok = await endpoints.invoke(api, {
      capability: 'text.generate',
      prompt: { name: 'summarize', version: 2, variables: { text: 'x' } },
    });
    expect(ok.prompt).toEqual({ name: 'summarize', version: 2 });
  });

  it('only lets a customer policy narrow the product policy', async () => {
    const store = new DemoStore();
    const acme = demo('product-admin', { customerTenantId: 'acme' }, store);
    expect(
      await code(
        endpoints.putModelPolicy(acme, {
          allowedModels: ['openai/text-embedding-3-large'],
          defaultModels: {},
          fallbackModels: {},
          credentialFallback: null,
          fallbackProviders: null,
          personalDataMode: false,
          redaction: DEFAULT_REDACTION_POLICY,
        }),
      ),
    ).toBe('invalid_model_policy');
  });

  it('keeps personal data mode and redaction on the product policy only', async () => {
    const store = new DemoStore();
    const product = demo('product-admin', {}, store);
    const view = await endpoints.modelPolicy(product);
    expect(view.effective.personalDataMode).toBe(true);
    expect(view.effective.redaction.mode).toBe('allowed');
    const saved = await endpoints.putModelPolicy(product, {
      ...view.policy!,
      personalDataMode: false,
      redaction: { ...DEFAULT_REDACTION_POLICY, mode: 'required', language: 'de' },
    });
    expect(saved.policy?.personalDataMode).toBe(false);
    expect(saved.effective.redaction).toMatchObject({ mode: 'required', language: 'de' });
    expect(
      await code(
        endpoints.putModelPolicy(product, {
          ...view.policy!,
          redaction: { ...DEFAULT_REDACTION_POLICY, customPatterns: [{ name: 'bad name', pattern: '(', score: 0.6 }] },
        }),
      ),
    ).toBe('validation_failed');
    const acme = demo('product-admin', { customerTenantId: 'acme' }, store);
    const acmeView = await endpoints.modelPolicy(acme);
    expect(acmeView.effective.redaction.mode).toBe('required');
    expect(await code(endpoints.putModelPolicy(acme, { ...acmeView.policy!, personalDataMode: true }))).toBe(
      'invalid_model_policy',
    );
  });

  it('attests and revokes zero retention, and rotation clears it', async () => {
    const api = demo('product-admin');
    const openai = (await endpoints.credentials(api)).credentials.find((c) => c.provider === 'openai')!;
    expect(openai.zeroRetentionAttestedAt).toBeNull();
    const attested = await endpoints.attestZeroRetention(api, openai.id);
    expect(attested.zeroRetentionAttestedAt).not.toBeNull();
    const rotated = await endpoints.rotateCredential(api, openai.id, 'sk-test-fake-0001');
    expect(rotated.zeroRetentionAttestedAt).toBeNull();
    await endpoints.attestZeroRetention(api, openai.id);
    expect((await endpoints.revokeZeroRetention(api, openai.id)).zeroRetentionAttestedAt).toBeNull();
    expect(await code(endpoints.attestZeroRetention(demo('finance-audit'), openai.id))).toBe('insufficient_scope');
  });

  it('checks personal data, reasoning, files and redaction on playground requests', async () => {
    const api = demo('product-admin');
    const ask = (over: object, input: object = {}) =>
      endpoints.invoke(api, {
        capability: 'text.generate',
        input: { messages: [{ role: 'user', content: 'Email jane@example.com about Jane Doe' }], ...input },
        ...over,
      });
    // The OpenAI credential has no zero-retention attestation; the Anthropic one has.
    expect(await code(ask({ dataClass: 'personal' }))).toBe('ai_policy_denied');
    const personal = await ask({ dataClass: 'personal', model: 'anthropic/claude-haiku-5-5' });
    expect(personal.truncated).toBe(false);
    expect(await code(ask({ model: 'openai/gpt-4o-mini' }, { reasoning: { effort: 'low' } }))).toBe('ai_validation');
    const reasoned = await ask({ model: 'anthropic/claude-haiku-5-5' }, { reasoning: { effort: 'high' } });
    expect(reasoned.usage.reasoningTokens).toBe(1024);
    expect(await code(ask({ model: 'anthropic/claude-haiku-5-5' }, { temperature: 0.2 }))).toBe('ai_validation');
    const pdf = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Summarise' },
            { type: 'document', mediaType: 'application/pdf', data: 'JVBERg==' },
          ],
        },
      ],
    };
    expect(await code(ask({ model: 'openai/gpt-4o-mini' }, pdf))).toBe('ai_validation');
    expect((await ask({ model: 'anthropic/claude-sonnet-5-5' }, pdf)).output.type).toBe('text');
    const redacted = await ask({ redaction: { enabled: true, restore: true } });
    expect(redacted.redaction?.entities).toEqual({ EMAIL: 1, PERSON: 1 });
    expect(
      await code(
        ask({ redaction: { enabled: true, restore: false, documentMode: 'image', entities: ['ORGANIZATION'] } }),
      ),
    ).toBe('ai_policy_denied');
    const truncated = await ask({}, { maxOutputTokens: 5 });
    expect(truncated).toMatchObject({ truncated: true, finishReason: 'length' });
    const [latest] = (await endpoints.usageRequests(api, { limit: 10 })).requests;
    expect(latest).toMatchObject({ personalData: false });
    const ledger = (await endpoints.usageRequests(api, { limit: 10 })).requests;
    expect(ledger.some((l) => l.personalData && l.redaction === null)).toBe(true);
    expect(ledger.some((l) => l.redaction?.entities['EMAIL'] === 1)).toBe(true);
  });

  it('streams playground requests and refuses files', async () => {
    const api = demo('product-admin');
    const events: StreamEvent[] = [];
    await endpoints.stream(
      api,
      { capability: 'text.generate', input: { messages: [{ role: 'user', content: 'Hello there' }] } },
      (e) => events.push(e),
    );
    expect(events[0]!.type).toBe('start');
    expect(events.at(-1)!.type).toBe('done');
    const text = events.map((e) => (e.type === 'delta' ? e.text : '')).join('');
    expect(text).toContain('Demo response');
    expect(
      await code(
        endpoints.stream(
          api,
          {
            capability: 'text.generate',
            model: 'anthropic/claude-haiku-5-5',
            input: {
              messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }] }],
            },
          },
          () => undefined,
        ),
      ),
    ).toBe('ai_validation');
  });

  it('runs ingestion as a job and rejects changed content for the same version', async () => {
    let now = Date.parse('2026-11-03T12:00:00Z');
    const store = new DemoStore(() => now);
    const api = demo('product-admin', {}, store);
    const res = await endpoints.ingest(api, {
      documentId: 'doc-1',
      version: '1',
      content: { type: 'text', text: 'Alpha beta.' },
    });
    expect(res.status).toBe('processing');
    expect((await endpoints.job(api, res.jobId!)).status).toBe('queued');
    now += 10_000;
    await endpoints.job(api, res.jobId!);
    now += 10_000;
    expect((await endpoints.job(api, res.jobId!)).status).toBe('succeeded');
    expect((await endpoints.document(api, 'doc-1')).status).toBe('ready');
    const again = await endpoints.ingest(api, {
      documentId: 'doc-1',
      version: '1',
      content: { type: 'text', text: 'Alpha beta.' },
    });
    expect(again.skipped).toBe(true);
    expect(
      await code(
        endpoints.ingest(api, { documentId: 'doc-1', version: '1', content: { type: 'text', text: 'Changed.' } }),
      ),
    ).toBe('version_conflict');
    expect(
      await code(
        endpoints.ingest(api, {
          documentId: 'doc-2',
          version: '1',
          content: { type: 'file', mediaType: 'application/pdf', base64: '' },
        }),
      ),
    ).toBe('unsupported_media_type');
  });

  it('validates usage report parameters', async () => {
    const api = demo('product-admin');
    expect(await code(endpoints.usageSummary(api, { from: '2026-11-02T00:00:00Z', to: '2026-11-01T00:00:00Z' }))).toBe(
      'validation_failed',
    );
    const customerOnly = demo('product-admin', { customerTenantId: 'acme' });
    expect(
      await code(
        endpoints.usageSummary(customerOnly, {
          from: '2026-10-01T00:00:00Z',
          to: '2026-11-04T00:00:00Z',
          customerTenantId: '*',
        }),
      ),
    ).toBe('validation_failed');
  });

  it('returns copies so callers cannot mutate the store', async () => {
    const api = demo('product-admin');
    const first = await endpoints.credentials(api);
    (first.credentials[0] as { status: string }).status = 'tampered';
    const second = await endpoints.credentials(api);
    expect(second.credentials[0]!.status).not.toBe('tampered');
  });

  it('builds sample values from a JSON schema', () => {
    expect(
      sampleFromSchema({
        type: 'object',
        properties: { a: { type: 'string' }, b: { enum: ['x'] }, c: { type: 'array', items: { type: 'integer' } } },
      }),
    ).toEqual({ a: 'example', b: 'x', c: [1] });
  });
});
