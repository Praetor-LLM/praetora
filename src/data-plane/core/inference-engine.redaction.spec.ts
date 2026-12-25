import { beforeEach, describe, expect, it } from 'vitest';
import {
  dataPlaneContext as context,
  fakeModel,
  InMemoryUsageLedger,
  scopeSnapshot,
} from '../../../test/support/data-plane-fixtures.js';
import { FakePiiDetector } from '../../../test/support/fake-pii-detector.js';
import { type AiError, DEFAULT_REDACTION_POLICY, type RedactionPolicy } from '../../ai/contracts/index.js';
import { FakeGatewayAdapter } from '../../gateway/index.js';
import { AdapterGatewayClient } from '../adapters/gateway-client.js';
import { type ScopeSnapshot } from '../contracts/policy-snapshot.js';
import { CapabilityRegistry } from './capability-registry.js';
import { InferenceEngine } from './inference-engine.js';
import { Redactor } from './redaction/redactor.js';

// PII redaction before the gateway (ADR 0029). The core guarantee under test: when redaction
// applies, no raw value reaches the gateway adapter, the usage ledger or an error, on any path.
// Synthetic values only.
const NAME = 'Maria Fakename';
const EMAIL = 'anna.fake@example.com';
const PASSPORT = 'X1234567Q';
const RAW = [NAME, EMAIL, PASSPORT];

const policy = (over: Partial<RedactionPolicy> = {}): RedactionPolicy => ({
  ...DEFAULT_REDACTION_POLICY,
  mode: 'allowed',
  ...over,
});
const scopeWith = (redaction: RedactionPolicy, over: Partial<ScopeSnapshot> = {}) =>
  scopeSnapshot({
    catalog: [fakeModel('repeat'), fakeModel('backup')],
    fallbacks: { chat: ['fake/backup'] },
    redaction,
    ...over,
  });
const chat = (content: unknown = `Customer ${NAME} (${EMAIL}), Passport No: ${PASSPORT}.`, over = {}) => ({
  capability: 'text.generate',
  input: { messages: [{ role: 'user', content }] },
  redaction: {},
  ...over,
});
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e as AiError,
  );
const leaks = (value: unknown) => RAW.filter((raw) => JSON.stringify(value).includes(raw));
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('InferenceEngine with PII redaction', () => {
  let gateway: FakeGatewayAdapter;
  let ledger: InMemoryUsageLedger;
  let detector: FakePiiDetector;
  let engine: InferenceEngine;

  beforeEach(() => {
    gateway = new FakeGatewayAdapter();
    ledger = new InMemoryUsageLedger();
    detector = new FakePiiDetector();
    engine = new InferenceEngine(
      new CapabilityRegistry(),
      new AdapterGatewayClient(gateway),
      ledger,
      { maxAttempts: 3, maxRetriesPerRoute: 1, retryBaseDelayMs: 1, retryMaxDelayMs: 5, rotationGraceMs: 60_000 },
      new Redactor(detector, { scoreThreshold: 0.3, minOcrConfidence: 60, maxPages: 10 }),
    );
  });

  it('sends only placeholders to the gateway and reports counts, never values', async () => {
    const response = await engine.invoke(context(), scopeWith(policy()), chat());
    expect(leaks(gateway.calls)).toEqual([]);
    expect(JSON.stringify(gateway.calls)).toContain('[[PERSON_1]] ([[EMAIL_1]]), Passport No: [[DOCUMENT_NUMBER_1]]');
    expect(response.redaction).toEqual({
      applied: true,
      engine: 'full',
      language: 'en',
      documentMode: 'text',
      entities: { DOCUMENT_NUMBER: 1, EMAIL: 1, PERSON: 1 },
    });
    // Without restore the caller gets the placeholders back.
    expect(leaks(response.output)).toEqual([]);
    expect(ledger.records[0]).toMatchObject({
      status: 'succeeded',
      redaction: { engine: 'full', entities: { DOCUMENT_NUMBER: 1, EMAIL: 1, PERSON: 1 } },
    });
    expect(leaks(ledger.records)).toEqual([]);
  });

  it('sends the same redacted input on every retry and fallback', async () => {
    gateway.failNext('fake/repeat', 'provider_transient', { times: 2 });
    await engine.invoke(context(), scopeWith(policy()), chat());
    expect(gateway.calls.map((c) => c.route.model.id)).toEqual(['fake/repeat', 'fake/repeat', 'fake/backup']);
    expect(leaks(gateway.calls)).toEqual([]);
    const sent = gateway.calls.map((c) => JSON.stringify(c.request));
    expect(new Set(sent).size).toBe(1);
    expect(detector.calls).toHaveLength(1);
  });

  it('restores values in text output when asked', async () => {
    const response = await engine.invoke(
      context(),
      scopeWith(policy()),
      chat(undefined, { redaction: { restore: true } }),
    );
    expect(response.output).toEqual({ type: 'text', text: `Customer ${NAME} (${EMAIL}), Passport No: ${PASSPORT}.` });
    expect(response.redaction).toMatchObject({ restored: 3, unresolved: 0 });
    expect(leaks(gateway.calls)).toEqual([]);
    expect(leaks(ledger.records)).toEqual([]);
  });

  it('restores structured output before validating it against the schema', async () => {
    // The pattern rejects a placeholder ("[[PERSON_1]]"): it passes only on restored output.
    const schema = {
      type: 'object',
      properties: { text: { type: 'string', pattern: '^Customer [A-Z][a-z]+ [A-Z]' } },
      required: ['text'],
    };
    const body = chat(undefined, {
      redaction: { restore: true },
      responseFormat: { type: 'json_schema', name: 'extract', schema },
    });
    const response = await engine.invoke(context(), scopeWith(policy()), body);
    expect(response.output).toEqual({
      type: 'json',
      value: { text: `Customer ${NAME} (${EMAIL}), Passport No: ${PASSPORT}.` },
    });
    expect(leaks(gateway.calls)).toEqual([]);
  });

  it('restores placeholders split across stream deltas', async () => {
    const session = await engine.stream(
      context(),
      scopeWith(policy()),
      chat(undefined, { redaction: { restore: true } }),
    );
    let text = '';
    let done: unknown;
    for await (const event of session.events) {
      if (event.type === 'delta') text += event.text;
      if (event.type === 'done') done = event;
    }
    expect(text).toBe(`Customer ${NAME} (${EMAIL}), Passport No: ${PASSPORT}.`);
    expect(done).toMatchObject({ redaction: { applied: true, restored: 3 } });
    expect(leaks(gateway.calls)).toEqual([]);
  });

  it('redacts prompt template variables, not the template', async () => {
    const scope = scopeWith(policy(), {
      prompts: {
        'review@1': {
          status: 'active',
          capability: 'text.generate',
          messages: [{ role: 'user', content: 'Review {{customer}}. Support: help@example.org' }],
          variables: [{ name: 'customer', required: true, maxLength: 1000 }],
          outputSchema: null,
        },
      },
    });
    const body = {
      capability: 'text.generate',
      prompt: { name: 'review', version: 1, variables: { customer: `${NAME} <${EMAIL}>` } },
      redaction: {},
    };
    const response = await engine.invoke(context(), scope, body);
    const sent = JSON.stringify(gateway.calls[0]!.request);
    expect(leaks(sent)).toEqual([]);
    expect(sent).toContain('Review [[PERSON_1]] <[[EMAIL_1]]>. Support: help@example.org');
    expect(response.prompt).toEqual({ name: 'review', version: 1 });
  });

  it('sends redacted OCR text instead of a scan, so a text-only model can serve it', async () => {
    const scope = scopeWith(policy(), { catalog: [fakeModel('repeat', ['chat'])], fallbacks: {} });
    const scan = b64(`Surname ${NAME}\nPassport No: ${PASSPORT}`);
    await engine.invoke(
      context(),
      scope,
      chat([
        { type: 'text', text: 'Summarise' },
        { type: 'image', mediaType: 'image/png', data: scan },
      ]),
    );
    expect(leaks(gateway.calls)).toEqual([]);
    expect(JSON.stringify(gateway.calls)).not.toContain(scan);
    expect(JSON.stringify(gateway.calls[0]!.request)).toContain(
      '[Image 1, page 1 of 1, redacted text recognized by OCR]',
    );
  });

  it('sends masked page images in image mode when the policy allows it', async () => {
    const scope = scopeWith(policy({ documentModes: ['text', 'image'] }), {
      catalog: [fakeModel('repeat', ['chat', 'image_input'])],
      fallbacks: {},
    });
    const scan = b64(`Name ${NAME}`);
    const response = await engine.invoke(
      context(),
      scope,
      chat([{ type: 'document', mediaType: 'application/pdf', data: scan }], { redaction: { documentMode: 'image' } }),
    );
    const messages = (gateway.calls[0]!.request as { input: { messages: { content: unknown }[] } }).input.messages;
    expect(messages[0]!.content).toEqual([expect.objectContaining({ type: 'image', mediaType: 'image/png' })]);
    expect(JSON.stringify(gateway.calls)).not.toContain(scan);
    expect(response.redaction).toMatchObject({ documentMode: 'image', entities: { PERSON: 1 } });
  });

  describe('fails closed', () => {
    it('sends nothing when detection fails, and records the failure without values', async () => {
      detector.failWith('failed', 'detection_failed');
      const error = await failure(engine.invoke(context(), scopeWith(policy()), chat()));
      expect(error?.code).toBe('redaction_failed');
      expect(gateway.calls).toHaveLength(0);
      expect(ledger.records[0]).toMatchObject({ status: 'failed', errorCode: 'redaction_failed' });
      expect(ledger.records[0]!.redaction).toBeUndefined();
      expect(leaks([error?.message, ledger.records])).toEqual([]);
      expect(ledger.leases.size).toBe(0);
    });

    it('sends nothing when the detector is down and a type has no rule', async () => {
      detector.failWith('unavailable');
      expect((await failure(engine.invoke(context(), scopeWith(policy()), chat())))?.code).toBe('redaction_failed');
      expect(gateway.calls).toHaveLength(0);
    });

    it('falls back to rules when the detector is down and every type has one', async () => {
      detector.failWith('unavailable');
      const body = chat(undefined, { redaction: { entities: ['EMAIL', 'DOCUMENT_NUMBER'] } });
      const response = await engine.invoke(context(), scopeWith(policy()), body);
      expect(response.redaction).toMatchObject({ engine: 'rules', entities: { EMAIL: 1, DOCUMENT_NUMBER: 1 } });
      expect(JSON.stringify(gateway.calls)).not.toContain(EMAIL);
    });

    it('sends nothing when the deadline passes during detection', async () => {
      detector.hang();
      const error = await failure(engine.invoke(context(), scopeWith(policy()), chat(undefined, { timeoutMs: 1_000 })));
      expect(error?.code).toBe('timeout');
      expect(gateway.calls).toHaveLength(0);
    });

    it('refuses low-confidence scans', async () => {
      const scan = b64(`@conf=20 ${NAME}`);
      const scope = scopeWith(policy(), { catalog: [fakeModel('repeat', ['chat', 'image_input'])], fallbacks: {} });
      const error = await failure(
        engine.invoke(context(), scope, chat([{ type: 'image', mediaType: 'image/png', data: scan }])),
      );
      expect(error?.code).toBe('redaction_unsupported');
      expect(gateway.calls).toHaveLength(0);
    });

    it('refuses embeddings and streaming scans before admission', async () => {
      const embed = { capability: 'text.embed', input: { texts: [EMAIL] }, redaction: {} };
      expect((await failure(engine.invoke(context(), scopeWith(policy()), embed)))?.code).toBe('redaction_unsupported');
      const scan = chat([{ type: 'image', mediaType: 'image/png', data: b64(NAME) }]);
      expect((await failure(engine.stream(context(), scopeWith(policy()), scan)))?.code).toBe('validation');
      expect(gateway.calls).toHaveLength(0);
      expect(detector.calls).toHaveLength(0);
    });
  });

  describe('policy', () => {
    it('refuses a redaction request when the product has not enabled it', async () => {
      const error = await failure(engine.invoke(context(), scopeWith(DEFAULT_REDACTION_POLICY), chat()));
      expect(error?.code).toBe('policy_denied');
      expect(gateway.calls).toHaveLength(0);
    });

    it('applies a required policy to requests that do not ask for it, and cannot be turned off', async () => {
      const scope = scopeWith(policy({ mode: 'required' }));
      const { redaction: _r, ...plain } = chat();
      const response = await engine.invoke(context(), scope, plain);
      expect(response.redaction?.applied).toBe(true);
      expect(leaks(gateway.calls)).toEqual([]);
      const off = await failure(engine.invoke(context(), scope, chat(undefined, { redaction: { enabled: false } })));
      expect(off?.code).toBe('policy_denied');
    });

    it('applies custom patterns from the policy', async () => {
      const scope = scopeWith(policy({ customPatterns: [{ name: 'APP_REF', pattern: 'APP-\\d{6}', score: 0.9 }] }));
      const response = await engine.invoke(context(), scope, chat('Reference APP-778812'));
      expect(JSON.stringify(gateway.calls)).not.toContain('APP-778812');
      expect(response.redaction?.entities).toEqual({ CUSTOM_APP_REF: 1 });
    });

    it('still enforces ADR 0027 for personal data: redaction is no substitute for attestation', async () => {
      const scope = scopeWith(policy(), { personalDataMode: true });
      const error = await failure(engine.invoke(context(), scope, chat(undefined, { dataClass: 'personal' })));
      expect(error?.code).toBe('policy_denied');
      expect(error?.message).toMatch(/zero data retention/);
      expect(gateway.calls).toHaveLength(0);
    });
  });

  describe('tenant isolation', () => {
    it("applies each product's own policy only", async () => {
      const a = scopeWith(
        policy({ mode: 'required', customPatterns: [{ name: 'A_REF', pattern: 'A-\\d{4}', score: 1 }] }),
      );
      const b = scopeWith(DEFAULT_REDACTION_POLICY, { productTenantId: 'p2', customerTenantId: 'cust-b' });
      await engine.invoke(context(), a, {
        capability: 'text.generate',
        input: { messages: [{ role: 'user', content: 'A-1234' }] },
      });
      await engine.invoke(context({ productTenantId: 'p2', customerTenantId: 'cust-b' }), b, {
        capability: 'text.generate',
        input: { messages: [{ role: 'user', content: 'A-1234' }] },
      });
      expect(JSON.stringify(gateway.calls[0]!.request)).not.toContain('A-1234');
      // Product B has no redaction: its content is its own and goes as sent.
      expect(JSON.stringify(gateway.calls[1]!.request)).toContain('A-1234');
      expect(detector.calls).toHaveLength(1);
    });

    it('keeps mappings per request: concurrent requests never restore each other values', async () => {
      const scope = scopeWith(policy());
      const body = (email: string) => chat(`mail ${email}`, { redaction: { restore: true } });
      const [one, two] = await Promise.all([
        engine.invoke(context(), scope, body('first.fake@example.com')),
        engine.invoke(
          context({ customerTenantId: 'cust-b' }),
          { ...scope, customerTenantId: 'cust-b' },
          body('second.fake@example.com'),
        ),
      ]);
      expect(one.output).toEqual({ type: 'text', text: 'mail first.fake@example.com' });
      expect(two.output).toEqual({ type: 'text', text: 'mail second.fake@example.com' });
      // Both were [[EMAIL_1]] in their own request.
      expect(gateway.calls.map((c) => JSON.stringify(c.request).includes('[[EMAIL_1]]'))).toEqual([true, true]);
    });
  });
});
