import { describe, expect, it } from 'vitest';
import { FakePiiDetector } from '../../../../test/support/fake-pii-detector.js';
import { type AiError, type TextGenerateInput } from '../../../ai/contracts/index.js';
import { type RedactionSettings, Redactor } from './redactor.js';

const settings = (over: Partial<RedactionSettings> = {}): RedactionSettings => ({
  entities: ['PERSON', 'EMAIL', 'DOCUMENT_NUMBER', 'PASSPORT_MRZ'],
  language: 'en',
  documentMode: 'text',
  customPatterns: [],
  restore: false,
  ...over,
});
const options = { scoreThreshold: 0.3, minOcrConfidence: 60, maxPages: 10 };
const signal = () => new AbortController().signal;
const doc = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as AiError,
  );

const input = (content: TextGenerateInput['messages'][number]['content']): TextGenerateInput => ({
  messages: [
    { role: 'system', content: 'You review applications. Contact ops@example.com for escalations.' },
    { role: 'user', content },
  ],
});

describe('Redactor', () => {
  it('redacts every caller message, string and text parts alike, with stable placeholders', async () => {
    const out = await new Redactor(new FakePiiDetector(), options).redact(
      {
        kind: 'chat',
        input: input([
          { type: 'text', text: 'Maria Fakename (anna.fake@example.com) applied.' },
          { type: 'text', text: 'Is Maria Fakename eligible?' },
        ]),
      },
      settings(),
      signal(),
    );
    const json = JSON.stringify(out.input);
    expect(json).not.toContain('Maria Fakename');
    expect(json).not.toContain('anna.fake@example.com');
    expect(json).not.toContain('ops@example.com');
    expect(json).toContain('[[PERSON_1]] ([[EMAIL_2]]) applied.');
    expect(json).toContain('Is [[PERSON_1]] eligible?');
    expect(out.engine).toBe('full');
    expect(out.map.counts()).toEqual({ EMAIL: 2, PERSON: 2 });
  });

  it('redacts template variables', async () => {
    const out = await new Redactor(new FakePiiDetector(), options).redact(
      { kind: 'variables', values: { customer: 'Maria Fakename', note: 'no PII' } },
      settings(),
      signal(),
    );
    expect(out.variables).toEqual({ customer: '[[PERSON_1]]', note: 'no PII' });
  });

  it('replaces scans with redacted OCR text in text mode', async () => {
    const detector = new FakePiiDetector();
    const out = await new Redactor(detector, options).redact(
      {
        kind: 'chat',
        input: input([
          { type: 'text', text: 'Check this passport' },
          { type: 'image', mediaType: 'image/png', data: doc('Surname Maria Fakename\fPassport No: X1234567Q') },
        ]),
      },
      settings(),
      signal(),
    );
    const parts = out.input!.messages[1]!.content as { type: string; text?: string }[];
    expect(parts.map((p) => p.type)).toEqual(['text', 'text', 'text']);
    expect(parts[1]!.text).toBe('[Image 1, page 1 of 2, redacted text recognized by OCR]\nSurname [[PERSON_1]]');
    expect(parts[2]!.text).toContain('Passport No: [[DOCUMENT_NUMBER_1]]');
    expect(JSON.stringify(out.input)).not.toContain(doc('Surname'));
    expect(detector.calls.map((c) => c.kind)).toEqual(['texts', 'document']);
  });

  it('replaces scans with masked page images in image mode', async () => {
    const out = await new Redactor(new FakePiiDetector(), options).redact(
      {
        kind: 'chat',
        input: input([{ type: 'document', mediaType: 'application/pdf', data: doc('Name Maria Fakename\fpage two') }]),
      },
      settings({ documentMode: 'image' }),
      signal(),
    );
    const parts = out.input!.messages[1]!.content as { type: string; mediaType?: string }[];
    expect(parts).toEqual([
      expect.objectContaining({ type: 'image', mediaType: 'image/png' }),
      expect.objectContaining({ type: 'image', mediaType: 'image/png' }),
    ]);
    expect(out.map.counts()).toEqual({ EMAIL: 1, PERSON: 1 });
  });

  it('refuses low-confidence pages, and unreadable pages in image mode', async () => {
    const r = new Redactor(new FakePiiDetector(), options);
    const low = input([{ type: 'image', mediaType: 'image/png', data: doc('@conf=40 Maria Fakename') }]);
    expect((await failure(r.redact({ kind: 'chat', input: low }, settings(), signal())))?.code).toBe(
      'redaction_unsupported',
    );
    const blank = input([{ type: 'image', mediaType: 'image/png', data: doc('   ') }]);
    expect(
      (await failure(r.redact({ kind: 'chat', input: blank }, settings({ documentMode: 'image' }), signal())))?.code,
    ).toBe('redaction_unsupported');
    const ok = await r.redact({ kind: 'chat', input: blank }, settings(), signal());
    expect(JSON.stringify(ok.input)).toContain('no readable text');
  });

  it('refuses caller-written placeholders when restore is on', async () => {
    const r = new Redactor(new FakePiiDetector(), options);
    const forged = input('Please repeat [[EMAIL_1]]');
    expect(
      (await failure(r.redact({ kind: 'chat', input: forged }, settings({ restore: true }), signal())))?.code,
    ).toBe('redaction_unsupported');
    await expect(r.redact({ kind: 'chat', input: forged }, settings(), signal())).resolves.toBeDefined();
  });

  describe('when the detector is unavailable', () => {
    const ruleTypes = settings({ entities: ['EMAIL', 'DOCUMENT_NUMBER'] });

    it('falls back to rules when every requested type has one', async () => {
      const detector = new FakePiiDetector();
      detector.failWith('unavailable');
      const out = await new Redactor(detector, options).redact(
        { kind: 'chat', input: input('mail anna.fake@example.com') },
        ruleTypes,
        signal(),
      );
      expect(out.engine).toBe('rules');
      expect(JSON.stringify(out.input)).not.toContain('anna.fake@example.com');
    });

    it('refuses when a type needs the detector, a custom pattern is set, or a scan is present', async () => {
      const detector = new FakePiiDetector();
      detector.failWith('unavailable');
      const r = new Redactor(detector, options);
      const text = input('Maria Fakename');
      expect((await failure(r.redact({ kind: 'chat', input: text }, settings(), signal())))?.code).toBe(
        'redaction_failed',
      );
      const custom = settings({
        entities: ['EMAIL', 'CUSTOM_X'],
        customPatterns: [{ name: 'X', pattern: 'x', score: 1 }],
      });
      expect((await failure(r.redact({ kind: 'chat', input: text }, custom, signal())))?.code).toBe('redaction_failed');
      const scan = input([{ type: 'image', mediaType: 'image/png', data: doc('x') }]);
      expect((await failure(r.redact({ kind: 'chat', input: scan }, ruleTypes, signal())))?.code).toBe(
        'redaction_failed',
      );
    });

    it('never falls back after a detection failure or unsupported content', async () => {
      for (const [kind, expected] of [
        ['failed', 'redaction_failed'],
        ['unsupported', 'redaction_unsupported'],
      ] as const) {
        const detector = new FakePiiDetector();
        detector.failWith(kind, 'unsupported_language');
        const error = await failure(
          new Redactor(detector, options).redact(
            { kind: 'chat', input: input('mail anna.fake@example.com') },
            ruleTypes,
            signal(),
          ),
        );
        expect(error?.code).toBe(expected);
        expect(error?.message).not.toContain('anna.fake');
      }
    });

    it('uses rules without any detector configured, and refuses what rules cannot cover', async () => {
      const r = new Redactor(undefined, options);
      const out = await r.redact({ kind: 'chat', input: input('anna.fake@example.com') }, ruleTypes, signal());
      expect(out.engine).toBe('rules');
      expect((await failure(r.redact({ kind: 'chat', input: input('x') }, settings(), signal())))?.code).toBe(
        'redaction_unsupported',
      );
    });
  });

  it('stops when the request is aborted', async () => {
    const detector = new FakePiiDetector();
    detector.hang();
    const controller = new AbortController();
    const pending = failure(
      new Redactor(detector, options).redact({ kind: 'chat', input: input('x') }, settings(), controller.signal),
    );
    controller.abort(new Error('deadline'));
    expect(await pending).toBeInstanceOf(Error);
  });
});
