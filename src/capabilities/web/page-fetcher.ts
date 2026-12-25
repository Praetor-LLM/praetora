import { createHash } from 'node:crypto';
import { type IncomingHttpHeaders } from 'node:http';
import { isFetchableUrl } from './address-policy.js';
import { extractHtml, type HtmlPage, type PageLink, type TextFormat } from './html-text.js';
import { fetchOnce, type PageNetwork, type PageResponse, TransportError } from './page-transport.js';
import { extractPdf } from './pdf-text.js';
import { wellFormed } from './well-formed.js';
import { ALLOW_ALL, parseRobots, ROBOTS_MAX_BYTES, type RobotsRules } from './robots.js';

// Stable outcome per page (docs/web.md). Only `ok` carries text and links. New codes may be added.
export const PAGE_OUTCOMES = [
  'ok',
  'blocked_url', // not http(s) on port 80/443, or not a public address
  'robots_disallowed', // robots.txt forbids it
  'robots_unavailable', // robots.txt could not be read (server error): treated as forbidden
  'login_required', // a login or a paywall
  'challenge_page', // a CAPTCHA or bot check
  'access_denied', // 403 without a recognised reason
  'not_found', // 404 or 410
  'rate_limited', // 429
  'http_error', // any other error status
  'unreachable', // DNS, connection or TLS failure
  'timeout',
  'too_large',
  'too_many_redirects',
  'unsupported_type',
  'unreadable_document', // a damaged, encrypted or image-only PDF
  'needs_javascript', // the page is empty until scripts run
] as const;
export type PageOutcome = (typeof PAGE_OUTCOMES)[number];

export interface FetchedPage {
  readonly url: string;
  readonly outcome: PageOutcome;
  readonly finalUrl: string | null;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly fetchedAt: string;
  readonly title: string | null;
  readonly text: string | null;
  readonly truncated: boolean;
  // Of the body as served, after removing any transfer compression.
  readonly sha256: string | null;
  readonly links: readonly PageLink[];
  readonly linksTruncated: boolean;
}

export interface FetchOptions {
  readonly format: TextFormat;
  readonly inlineLinks: boolean;
  readonly maxTextChars: number;
}

export interface PageFetcherConfig {
  readonly maxPageBytes: number;
  readonly pageTimeoutMs: number;
  readonly contactUrl: string | undefined;
}

// The product token robots.txt rules are matched against.
export const CRAWLER_TOKEN = 'PraetorBot';
const MAX_REDIRECTS = 5;
const MAX_PARALLEL_HOSTS = 5;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const HTML_TYPES: ReadonlySet<string> = new Set(['text/html', 'application/xhtml+xml']);
const PLAIN_TYPES: ReadonlySet<string> = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/xml',
  'application/xml',
  'application/json',
]);
const LOGIN_PATH = /(?:^|[/._-])(?:log-?in|sign-?in|sso|saml2?|oauth2?|cas|authenticate)(?:[/._-]|$)/i;

type Progress = { finalUrl: URL | null; status: number | null; contentType: string | null };

class OutcomeError extends Error {
  constructor(readonly outcome: Exclude<PageOutcome, 'ok'>) {
    super(outcome);
  }
}

// Fetches public web pages politely and safely (ADR 0032). A page that cannot be read is an
// outcome, not an error; only the caller going away rejects.
export class PageFetcher {
  private readonly userAgent: string;

  constructor(
    private readonly network: PageNetwork,
    private readonly config: PageFetcherConfig,
  ) {
    const contact = config.contactUrl === undefined ? '' : ` (+${config.contactUrl})`;
    this.userAgent = `Mozilla/5.0 (compatible; ${CRAWLER_TOKEN}/1.0)${contact}`;
  }

  // Pages of one host are fetched one after another, hosts in parallel. `deadline` ends the whole
  // batch (remaining pages time out); `caller` aborting rejects. robots.txt is kept for this call
  // only, so nothing is shared between customers.
  async fetchAll(
    urls: readonly string[],
    options: FetchOptions,
    signals: { readonly caller?: AbortSignal | undefined; readonly deadline: AbortSignal },
  ): Promise<FetchedPage[]> {
    const pages = new Array<FetchedPage>(urls.length);
    const byHost = new Map<string, { url: string; index: number }[]>();
    urls.forEach((url, index) => {
      const host = URL.parse(url)?.host ?? '';
      byHost.set(host, [...(byHost.get(host) ?? []), { url, index }]);
    });
    const robots = new Map<string, Promise<RobotsRules>>();
    const queue = [...byHost.values()];
    const worker = async () => {
      for (let host = queue.shift(); host !== undefined; host = queue.shift()) {
        for (const { url, index } of host) pages[index] = await this.fetchPage(url, options, robots, signals);
      }
    };
    await Promise.all(Array.from({ length: Math.min(queue.length, MAX_PARALLEL_HOSTS) }, worker));
    return pages;
  }

  private async fetchPage(
    requested: string,
    options: FetchOptions,
    robots: Map<string, Promise<RobotsRules>>,
    signals: { readonly caller?: AbortSignal | undefined; readonly deadline: AbortSignal },
  ): Promise<FetchedPage> {
    const progress: Progress = { finalUrl: null, status: null, contentType: null };
    const signal = AbortSignal.any([
      signals.deadline,
      ...(signals.caller === undefined ? [] : [signals.caller]),
      AbortSignal.timeout(this.config.pageTimeoutMs),
    ]);
    const base = { url: requested, fetchedAt: new Date().toISOString() };
    try {
      const { url, response } = await this.follow(requested, robots, progress, signal);
      const content = await readContent(url, response, options, signal);
      const text = wellFormed(content.text.slice(0, options.maxTextChars));
      return {
        ...base,
        outcome: 'ok',
        finalUrl: url.href,
        httpStatus: response.status,
        contentType: progress.contentType,
        title: content.title,
        text,
        truncated: content.truncated || content.text.length > options.maxTextChars,
        sha256: createHash('sha256')
          .update(response.body ?? '')
          .digest('hex'),
        links: content.links,
        linksTruncated: content.linksTruncated,
      };
    } catch (err: unknown) {
      signals.caller?.throwIfAborted();
      return {
        ...base,
        outcome: outcomeOf(err, signal),
        finalUrl: progress.finalUrl?.href ?? null,
        httpStatus: progress.status,
        contentType: progress.contentType,
        title: null,
        text: null,
        truncated: false,
        sha256: null,
        links: [],
        linksTruncated: false,
      };
    }
  }

  // Every hop is checked like the first URL: scheme, port, public address and robots.txt.
  private async follow(
    requested: string,
    robots: Map<string, Promise<RobotsRules>>,
    progress: Progress,
    signal: AbortSignal,
  ): Promise<{ url: URL; response: PageResponse }> {
    let url = URL.parse(requested);
    for (let hop = 0; ; hop++) {
      if (url === null || !isFetchableUrl(url)) throw new OutcomeError('blocked_url');
      progress.finalUrl = url;
      const rules = await this.robotsFor(url, robots, signal);
      if (!rules.isAllowed(url)) throw new OutcomeError('robots_disallowed');
      const response = await fetchOnce(
        this.network,
        {
          url,
          userAgent: this.userAgent,
          accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8,*/*;q=0.1',
          maxBytes: this.config.maxPageBytes,
          // Error pages are read only where they can tell a bot check from a plain refusal.
          wantBody: (status, headers) =>
            status === 403 || status === 429 || status === 503
              ? HTML_TYPES.has(mediaType(headers) ?? '')
              : status >= 200 && status < 300 && isSupported(mediaType(headers)),
        },
        signal,
      );
      progress.status = response.status;
      progress.contentType = mediaType(response.headers);
      const location = response.headers.location;
      if (!REDIRECTS.has(response.status) || location === undefined) {
        assertReadable(url, response);
        return { url, response };
      }
      if (hop >= MAX_REDIRECTS) throw new OutcomeError('too_many_redirects');
      const next = URL.parse(location, url.href);
      if (next !== null && LOGIN_PATH.test(next.pathname) && !LOGIN_PATH.test(url.pathname)) {
        throw new OutcomeError('login_required');
      }
      url = next;
    }
  }

  private robotsFor(url: URL, cache: Map<string, Promise<RobotsRules>>, signal: AbortSignal): Promise<RobotsRules> {
    const known = cache.get(url.origin);
    if (known !== undefined) return known;
    const loading = this.loadRobots(url.origin, signal);
    cache.set(url.origin, loading);
    // A failure belongs to the page that hit it; the next page of the host tries again.
    loading.catch(() => cache.delete(url.origin));
    return loading;
  }

  // RFC 9309: a missing file (4xx) allows everything, a server error allows nothing.
  private async loadRobots(origin: string, signal: AbortSignal): Promise<RobotsRules> {
    let url: URL | null = new URL('/robots.txt', origin);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (url === null || !isFetchableUrl(url)) throw new OutcomeError('robots_unavailable');
      const response: PageResponse = await fetchOnce(
        this.network,
        {
          url,
          userAgent: this.userAgent,
          accept: 'text/plain,*/*;q=0.1',
          maxBytes: ROBOTS_MAX_BYTES,
          truncate: true,
          wantBody: (status) => status >= 200 && status < 300,
        },
        signal,
      );
      const { status, body, headers } = response;
      if (body !== null) return parseRobots(body.toString('utf8'), CRAWLER_TOKEN);
      if (REDIRECTS.has(status) && headers.location !== undefined) {
        url = URL.parse(headers.location, url.href);
        continue;
      }
      if (status >= 400 && status < 500 && status !== 429) return ALLOW_ALL;
      throw new OutcomeError('robots_unavailable');
    }
    return ALLOW_ALL;
  }
}

function outcomeOf(err: unknown, signal: AbortSignal): PageOutcome {
  if (err instanceof OutcomeError) return err.outcome;
  if (signal.aborted) return 'timeout';
  if (err instanceof TransportError) return err.kind === 'blocked' ? 'blocked_url' : err.kind;
  return 'unreachable';
}

function assertReadable(url: URL, response: PageResponse): void {
  const { status, headers, body } = response;
  if (headers['cf-mitigated'] === 'challenge') throw new OutcomeError('challenge_page');
  if (status === 401 || status === 402 || status === 407) throw new OutcomeError('login_required');
  if (status === 404 || status === 410) throw new OutcomeError('not_found');
  if (status === 403 || status === 429 || status === 503) {
    if (body !== null && CHALLENGE_MARKUP.test(body.toString('latin1'))) throw new OutcomeError('challenge_page');
    throw new OutcomeError(status === 403 ? 'access_denied' : status === 429 ? 'rate_limited' : 'http_error');
  }
  if (status < 200 || status >= 300) throw new OutcomeError('http_error');
  if (!isSupported(mediaType(headers))) throw new OutcomeError('unsupported_type');
}

// Vendor markup of interstitial bot checks. Ordinary pages can carry some of it, so on a
// successful response it counts only when there is next to no text (see classify()).
const CHALLENGE_MARKUP =
  /cdn-cgi\/challenge-platform|cf-chl-|challenges\.cloudflare\.com|captcha-delivery\.com|px-captcha|_Incapsula_Resource|awswaf|g-recaptcha|h-captcha|hcaptcha\.com/i;
const CHALLENGE_TITLE =
  /just a moment|attention required|are you (?:a )?(?:human|robot)|verify(?:ing)? (?:that )?you are|security check|captcha/i;

function classify(html: string, page: HtmlPage): Exclude<PageOutcome, 'ok'> | undefined {
  const chars = page.text.length;
  if (chars < 600 && (CHALLENGE_TITLE.test(page.title ?? '') || CHALLENGE_MARKUP.test(html))) return 'challenge_page';
  if (chars < 600 && page.hasPasswordField) return 'login_required';
  if (chars < 1_500 && page.paywalled) return 'login_required';
  if (page.hasScripts && (chars < 50 || (chars < 200 && page.hasAppShell))) return 'needs_javascript';
  return undefined;
}

interface PageContent {
  readonly title: string | null;
  readonly text: string;
  readonly truncated: boolean;
  readonly links: readonly PageLink[];
  readonly linksTruncated: boolean;
}

async function readContent(
  url: URL,
  response: PageResponse,
  options: FetchOptions,
  signal: AbortSignal,
): Promise<PageContent> {
  const body = response.body ?? Buffer.alloc(0);
  const declared = mediaType(response.headers);
  const isPdf = body.subarray(0, 1_024).includes('%PDF-');
  // Servers mislabel PDFs both ways; the bytes decide.
  if (declared === 'application/pdf' || (isPdf && (declared === null || declared === 'application/octet-stream'))) {
    if (!isPdf) throw new OutcomeError('unreadable_document');
    try {
      const pdf = await extractPdf(body, signal);
      if (pdf.text === '') throw new OutcomeError('unreadable_document');
      return { ...pdf, links: [], linksTruncated: false };
    } catch (err: unknown) {
      if (signal.aborted) throw err;
      throw new OutcomeError('unreadable_document');
    }
  }
  if (declared === 'application/octet-stream') throw new OutcomeError('unsupported_type');
  const text = decodeText(body, response.headers);
  if (declared !== null && PLAIN_TYPES.has(declared)) {
    return { title: null, text: text.trim(), truncated: false, links: [], linksTruncated: false };
  }
  if (declared === null && !/^\s*</.test(text)) throw new OutcomeError('unsupported_type');
  const page = extractHtml(text, url, options);
  const problem = classify(text, page);
  if (problem !== undefined) throw new OutcomeError(problem);
  return {
    title: page.title,
    text: page.text,
    truncated: page.truncated,
    links: page.links,
    linksTruncated: page.linksTruncated,
  };
}

function mediaType(headers: IncomingHttpHeaders): string | null {
  const type = headers['content-type']?.split(';', 1)[0]!.trim().toLowerCase().slice(0, 100);
  return type === undefined || type === '' ? null : type;
}

function isSupported(type: string | null): boolean {
  return (
    type === null ||
    HTML_TYPES.has(type) ||
    PLAIN_TYPES.has(type) ||
    type === 'application/pdf' ||
    type === 'application/octet-stream' // downloaded only to see whether it is a mislabelled PDF
  );
}

function decodeText(body: Buffer, headers: IncomingHttpHeaders): string {
  const bom =
    body[0] === 0xff && body[1] === 0xfe ? 'utf-16le' : body[0] === 0xfe && body[1] === 0xff ? 'utf-16be' : undefined;
  const declared =
    /charset\s*=\s*"?([\w:-]+)/i.exec(headers['content-type'] ?? '')?.[1] ??
    /<meta[^>]{0,200}charset\s*=\s*["']?([\w:-]+)/i.exec(body.subarray(0, 4_096).toString('latin1'))?.[1];
  try {
    return new TextDecoder(bom ?? declared ?? 'utf-8').decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}
