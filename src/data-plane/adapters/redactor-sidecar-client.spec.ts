import { describe, expect, it } from 'vitest';
import { Secret } from '../../config/secret.js';
import { PiiDetectorError } from '../core/ports.js';
import { RedactorSidecarClient } from './redactor-sidecar-client.js';

const TOKEN = 'redactor-test-token-fake-0000';
const settings = { language: 'en', entities: ['EMAIL'], customPatterns: [], scoreThreshold: 0.3 };

function client(respond: (url: string, init: RequestInit) => Response | Promise<Response>, timeoutMs = 1_000) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return respond(url, init);
  }) as unknown as typeof globalThis.fetch;
  return {
    seen,
    c: new RedactorSidecarClient({ baseUrl: 'http://redactor:8080', token: new Secret(TOKEN), timeoutMs, fetch }),
  };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const kind = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof PiiDetectorError ? `${e.kind}:${e.reason}` : 'other'),
  );

describe('RedactorSidecarClient', () => {
  it('posts the analysis request with the bearer token and returns spans', async () => {
    const { c, seen } = client(() => json(200, { results: [[{ type: 'EMAIL', start: 0, end: 5, score: 1 }]] }));
    const out = await c.analyzeTexts({ ...settings, texts: ['a@b.c'] }, new AbortController().signal);
    expect(out).toEqual([[{ type: 'EMAIL', start: 0, end: 5, score: 1 }]]);
    expect(seen[0]!.url).toBe('http://redactor:8080/v1/texts/analyze');
    expect((seen[0]!.init.headers as Record<string, string>)['authorization']).toBe(`Bearer ${TOKEN}`);
  });

  it('maps responses to failure kinds', async () => {
    const cases: [Response, string][] = [
      [json(422, { error: 'unsupported_language' }), 'unsupported:unsupported_language'],
      [json(413, { error: 'payload_too_large' }), 'unsupported:payload_too_large'],
      [json(503, { error: 'detection_failed' }), 'failed:detection_failed'],
      [json(400, { error: 'invalid_request' }), 'failed:invalid_request'],
      [json(500, { error: 'internal' }), 'unavailable:internal'],
      [json(401, { error: 'unauthorized' }), 'unavailable:unauthorized'],
      [new Response('<html>bad gateway</html>', { status: 502 }), 'unavailable:status_502'],
      [json(200, { results: 'nope' }), 'failed:malformed_response'],
    ];
    for (const [response, expected] of cases) {
      const { c } = client(() => response);
      expect(await kind(c.analyzeTexts({ ...settings, texts: ['x'] }, new AbortController().signal))).toBe(expected);
    }
  });

  it('treats network errors and its own timeout as unavailable, the caller abort as an abort', async () => {
    const refused = client(() => Promise.reject(new TypeError('fetch failed'))).c;
    expect(await kind(refused.analyzeTexts({ ...settings, texts: ['x'] }, new AbortController().signal))).toBe(
      'unavailable:unreachable',
    );
    const hanging = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    const slow = client(hanging, 20).c;
    expect(await kind(slow.analyzeTexts({ ...settings, texts: ['x'] }, new AbortController().signal))).toBe(
      'unavailable:unreachable',
    );
    const controller = new AbortController();
    const pending = kind(client(hanging, 5_000).c.analyzeTexts({ ...settings, texts: ['x'] }, controller.signal));
    controller.abort(new Error('caller gone'));
    expect(await pending).toBe('other');
  });

  it('validates document responses', async () => {
    const page = { confidence: 91.5, words: 3, spans: [], text: 'a b c' };
    const { c } = client(() => json(200, { pages: [page] }));
    const out = await c.analyzeDocument(
      { ...settings, mediaType: 'image/png', data: 'AAAA', mode: 'text', maxPages: 10 },
      new AbortController().signal,
    );
    expect(out).toEqual([page]);
  });
});
