import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { html, pdf, redirect, startWebStub, type WebStub } from '../../../test/support/web-stub-server.js';
import { PageFetcher } from './page-fetcher.js';
import { PUBLIC_NETWORK } from './page-transport.js';

const ARTICLE = `<title>T</title><main><h1>Hello</h1><p>${'Some readable words. '.repeat(20)}</p></main>`;
const OPTIONS = { format: 'markdown', inlineLinks: true, maxTextChars: 10_000 } as const;

let stub: WebStub;
const fetcher = (over = {}) =>
  new PageFetcher(stub.network, { maxPageBytes: 50_000, pageTimeoutMs: 5_000, contactUrl: undefined, ...over });
const get = async (url: string, over = {}, options = {}) =>
  (await fetcher(over).fetchAll([url], { ...OPTIONS, ...options }, { deadline: AbortSignal.timeout(10_000) }))[0]!;
const outcome = async (url: string, over = {}) => (await get(url, over)).outcome;

beforeAll(async () => {
  stub = await startWebStub();
});
afterAll(() => stub.close());
beforeEach(() => {
  stub.pages.clear();
  stub.requests.length = 0;
  stub.privateHosts.clear();
});

describe('PageFetcher', () => {
  it('returns text, metadata, hash and links of a page', async () => {
    const body = `${ARTICLE}<a href="/next">Next</a>`;
    stub.pages.set('a.example/p', html(body));
    const page = await get('http://a.example/p');
    expect(page).toMatchObject({
      url: 'http://a.example/p',
      finalUrl: 'http://a.example/p',
      outcome: 'ok',
      httpStatus: 200,
      contentType: 'text/html',
      title: 'T',
      truncated: false,
      sha256: createHash('sha256').update(body).digest('hex'),
      links: [{ url: 'http://a.example/next', text: 'Next' }],
    });
    expect(page.text).toMatch(/^# Hello\n\nSome readable words\./);
  });

  it('identifies itself and sends no cookies or credentials, even after Set-Cookie', async () => {
    stub.pages.set('a.example/p', (_req, res) => {
      res.writeHead(302, { location: '/q', 'set-cookie': 'sid=1' });
      res.end();
    });
    stub.pages.set('a.example/q', html(ARTICLE));
    expect((await get('http://a.example/p', { contactUrl: 'https://bot.example/about' })).outcome).toBe('ok');
    for (const { headers } of stub.requests) {
      expect(headers['user-agent']).toBe('Mozilla/5.0 (compatible; PraetorBot/1.0) (+https://bot.example/about)');
      expect(headers.cookie).toBeUndefined();
      expect(headers.authorization).toBeUndefined();
      expect(headers.referer).toBeUndefined();
    }
  });

  it('truncates long text', async () => {
    stub.pages.set('a.example/p', html(ARTICLE));
    const page = await get('http://a.example/p', {}, { maxTextChars: 50 });
    expect(page.text).toHaveLength(50);
    expect(page.truncated).toBe(true);
  });

  it('decodes compressed bodies and other charsets', async () => {
    stub.pages.set('a.example/gz', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      res.end(gzipSync(ARTICLE));
    });
    stub.pages.set('a.example/latin', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=iso-8859-1' });
      res.end(Buffer.from('café', 'latin1'));
    });
    expect((await get('http://a.example/gz')).title).toBe('T');
    expect((await get('http://a.example/latin')).text).toBe('café');
  });

  it('converts PDFs to text, also when mislabelled', async () => {
    for (const [path, type] of [
      ['x.pdf', 'application/pdf'],
      ['y', 'application/octet-stream'],
    ]) {
      stub.pages.set(`a.example/${path}`, (_req, res) => {
        res.writeHead(200, { 'content-type': type });
        res.end(pdf('Shipping is 9000 per year'));
      });
      expect(await get(`http://a.example/${path}`)).toMatchObject({ outcome: 'ok', text: 'Shipping is 9000 per year' });
    }
    stub.pages.set('a.example/bad.pdf', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end('%PDF-1.4 garbage');
    });
    expect(await outcome('http://a.example/bad.pdf')).toBe('unreadable_document');
  });

  describe('SSRF protection', () => {
    it('refuses a host that resolves to a private address, without connecting', async () => {
      stub.privateHosts.add('internal.example');
      stub.pages.set('internal.example/', html(ARTICLE));
      expect(await outcome('http://internal.example/')).toBe('blocked_url');
      expect(stub.requests).toEqual([]);
    });

    it('refuses a host with one private address among public ones', async () => {
      const network = {
        ...stub.network,
        resolve: () =>
          Promise.resolve([
            { address: '127.0.0.1', family: 4 },
            { address: '10.0.0.7', family: 4 },
          ]),
      };
      const [page] = await new PageFetcher(network, {
        maxPageBytes: 1_000,
        pageTimeoutMs: 1_000,
        contactUrl: undefined,
      }).fetchAll(['http://mixed.example/'], OPTIONS, { deadline: AbortSignal.timeout(2_000) });
      expect(page!.outcome).toBe('blocked_url');
      expect(stub.requests).toEqual([]);
    });

    it.each([
      'http://internal.example/',
      'http://169.254.169.254/latest/meta-data/',
      'http://a.example:8080/',
      'file:///etc/passwd',
    ])('checks redirect targets again: %s', async (target) => {
      stub.privateHosts.add('internal.example');
      stub.pages.set('a.example/p', redirect(target));
      const page = await get('http://a.example/p');
      expect(page.outcome).toBe('blocked_url');
      expect(page.text).toBeNull();
      expect(stub.requests.map((r) => r.host)).toEqual(['a.example', 'a.example']);
    });

    it('does not follow a robots.txt redirect to a private address', async () => {
      stub.privateHosts.add('internal.example');
      stub.pages.set('a.example/robots.txt', redirect('http://internal.example/robots.txt'));
      stub.pages.set('a.example/p', html(ARTICLE));
      expect(await outcome('http://a.example/p')).toBe('blocked_url');
    });

    it('connects to the checked address even if the name resolves differently later', async () => {
      let calls = 0;
      const network = {
        ...stub.network,
        resolve: () => Promise.resolve([{ address: ++calls % 2 === 1 ? '127.0.0.1' : '10.0.0.7', family: 4 }]),
      };
      const [page] = await new PageFetcher(network, {
        maxPageBytes: 50_000,
        pageTimeoutMs: 2_000,
        contactUrl: undefined,
      }).fetchAll(['http://rebind.example/'], OPTIONS, { deadline: AbortSignal.timeout(3_000) });
      // First lookup (robots.txt) is allowed; the second is private and refused before connecting.
      expect(page!.outcome).toBe('blocked_url');
      expect(calls).toBe(2);
    });

    it.each([
      'http://127.0.0.1/',
      'http://2130706433/',
      'http://0x7f.1/',
      'http://[::1]/',
      'http://[::ffff:7f00:1]/',
      'http://localhost/',
    ])('the production network refuses %s', async (url) => {
      const [page] = await new PageFetcher(PUBLIC_NETWORK, {
        maxPageBytes: 1_000,
        pageTimeoutMs: 2_000,
        contactUrl: undefined,
      }).fetchAll([url], OPTIONS, { deadline: AbortSignal.timeout(3_000) });
      expect(page!.outcome).toBe('blocked_url');
    });
  });

  describe('robots.txt', () => {
    const robots = (body: string, status = 200) =>
      stub.pages.set('a.example/robots.txt', (_req, res) => {
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(body);
      });

    it('does not request a disallowed page', async () => {
      robots('User-agent: PraetorBot\nDisallow: /p');
      stub.pages.set('a.example/p', html(ARTICLE));
      expect(await outcome('http://a.example/p')).toBe('robots_disallowed');
      expect(stub.requests.map((r) => r.path)).toEqual(['/robots.txt']);
    });

    it('applies the rules of a redirect target', async () => {
      stub.pages.set('b.example/robots.txt', (_req, res) => res.end('User-agent: *\nDisallow: /'));
      stub.pages.set('a.example/p', redirect('http://b.example/p'));
      stub.pages.set('b.example/p', html(ARTICLE));
      expect(await outcome('http://a.example/p')).toBe('robots_disallowed');
      expect(stub.requests.some((r) => r.host === 'b.example' && r.path === '/p')).toBe(false);
    });

    it('treats a server error as forbidden and reads the file once per host and call', async () => {
      robots('', 503);
      expect(await outcome('http://a.example/p')).toBe('robots_unavailable');
      stub.requests.length = 0;
      robots('User-agent: *\nAllow: /');
      stub.pages.set('a.example/1', html(ARTICLE));
      stub.pages.set('a.example/2', html(ARTICLE));
      const pages = await fetcher().fetchAll(['http://a.example/1', 'http://a.example/2'], OPTIONS, {
        deadline: AbortSignal.timeout(5_000),
      });
      expect(pages.map((p) => p.outcome)).toEqual(['ok', 'ok']);
      expect(stub.requests.map((r) => r.path)).toEqual(['/robots.txt', '/1', '/2']);
    });
  });

  describe('outcome codes', () => {
    const SHORT = '<title>x</title><p>Short</p>';
    it.each([
      ['login_required', html(SHORT, {}, 401)],
      ['login_required', redirect('/login?next=/p')],
      ['login_required', html('<title>Sign in</title><form><input type="password"></form>')],
      [
        'login_required',
        html('<script type="application/ld+json">{"isAccessibleForFree":false}</script><p>Subscribe</p>'),
      ],
      [
        'challenge_page',
        html('<title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/x"></script>', {}, 403),
      ],
      ['challenge_page', html(SHORT, { 'cf-mitigated': 'challenge' }, 403)],
      ['challenge_page', html('<title>Are you a robot?</title><p>Tick the box</p>')],
      ['access_denied', html(SHORT, {}, 403)],
      ['not_found', html(SHORT, {}, 404)],
      ['not_found', html(SHORT, {}, 410)],
      ['rate_limited', html(SHORT, {}, 429)],
      ['http_error', html(SHORT, {}, 500)],
      ['needs_javascript', html('<div id="root"></div><script src="/app.js"></script>')],
      ['unsupported_type', html('x', { 'content-type': 'image/png' })],
      ['too_large', html(`<p>${'x'.repeat(60_000)}</p>`)],
      ['too_many_redirects', redirect('/p')],
    ])('%s', async (expected, handler) => {
      stub.pages.set('a.example/p', handler);
      const page = await get('http://a.example/p');
      expect(page).toMatchObject({ outcome: expected, text: null, sha256: null, links: [] });
    });

    it('stops a compression bomb', async () => {
      stub.pages.set('a.example/p', (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
        res.end(gzipSync(Buffer.alloc(20_000_000)));
      });
      expect(await outcome('http://a.example/p')).toBe('too_large');
    });

    it('times out one page without failing the others', async () => {
      stub.pages.set('slow.example/p', () => undefined);
      stub.pages.set('a.example/p', html(ARTICLE));
      const pages = await fetcher({ pageTimeoutMs: 300 }).fetchAll(
        ['http://slow.example/p', 'http://a.example/p'],
        OPTIONS,
        {
          deadline: AbortSignal.timeout(5_000),
        },
      );
      expect(pages.map((p) => p.outcome)).toEqual(['timeout', 'ok']);
    });

    it('reports a dropped connection as unreachable', async () => {
      stub.pages.set('a.example/p', (req) => req.socket.destroy());
      expect(await outcome('http://a.example/p')).toBe('unreachable');
    });

    it('does not mistake an ordinary page for a challenge or a login', async () => {
      stub.pages.set(
        'a.example/p',
        html(
          `${ARTICLE}${ARTICLE}<script src="/cdn-cgi/challenge-platform/scripts/jsd"></script><input type="password">`,
        ),
      );
      // The article alone is over the threshold.
      stub.pages.set(
        'a.example/q',
        html(
          `<main><p>${'Long enough text. '.repeat(60)}</p></main><div class="g-recaptcha"></div><input type="password">`,
        ),
      );
      expect(await outcome('http://a.example/q')).toBe('ok');
    });
  });

  it('rejects when the caller goes away', async () => {
    stub.pages.set('a.example/p', () => undefined);
    const caller = new AbortController();
    const running = fetcher().fetchAll(['http://a.example/p'], OPTIONS, {
      caller: caller.signal,
      deadline: AbortSignal.timeout(5_000),
    });
    setTimeout(() => caller.abort(), 50);
    await expect(running).rejects.toThrow();
  });
});
