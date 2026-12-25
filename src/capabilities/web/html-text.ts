import { type AnyNode, type Document, DomHandler, type Element, isTag, isText, type ParentNode } from 'domhandler';
import { Parser } from 'htmlparser2';

export type TextFormat = 'markdown' | 'text';

export interface PageLink {
  readonly url: string;
  readonly text: string;
}

export interface HtmlPage {
  readonly title: string | null;
  readonly text: string;
  // The markup was nested too deeply to read to the end.
  readonly truncated: boolean;
  readonly links: readonly PageLink[];
  readonly linksTruncated: boolean;
  // Signals for telling an article from a login form, a bot challenge or a script-only shell.
  readonly hasPasswordField: boolean;
  readonly hasScripts: boolean;
  readonly hasAppShell: boolean;
  readonly paywalled: boolean;
}

export interface HtmlOptions {
  readonly format: TextFormat;
  // Markdown link targets in the text. The links list is separate and always complete.
  readonly inlineLinks: boolean;
}

export const MAX_LINKS = 500;
const MAX_LINK_TEXT = 300;
const MAX_URL = 2_048;
// Deeper markup is flattened to plain text: bounds recursion and re-indentation on hostile pages.
const MAX_DEPTH = 200;
const MAX_NESTING = 8;
// Browsers stop nesting at 512. The parser's cost grows with the square of the depth, so parsing
// stops here and keeps what was read.
const MAX_PARSE_DEPTH = 2_000;
const MIN_MAIN_CHARS = 200;
const MAX_TABLE_ROWS = 2_000;
// Work limits for pages built to be slow: elements visited per one-line text, anchors looked at.
const MAX_TEXT_NODES = 5_000;
const MAX_ANCHORS = 5_000;

const DROPPED = new Set(
  'title script style noscript template svg canvas iframe object embed audio video map head nav button input select textarea option dialog math'.split(
    ' ',
  ),
);
const DROPPED_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'search', 'dialog', 'alertdialog', 'menu']);
const BLOCKS = new Set(
  'address article aside blockquote body dd details div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr html legend li main ol p pre section summary table tbody td tfoot th thead tr ul'.split(
    ' ',
  ),
);

// Reduces a page to its readable content: headings, paragraphs, lists, tables, code and quotes.
// Navigation, scripts, form controls and anything hidden from a reader are left out.
export function extractHtml(html: string, pageUrl: URL, options: HtmlOptions): HtmlPage {
  const { document, truncated } = parsePage(html);
  const survey = surveyPage(document, pageUrl);
  const render = (node: ParentNode, inArticle: boolean) => new Renderer(survey.base, options, inArticle).render(node);
  let text = survey.main === undefined ? '' : render(survey.main, true);
  // A main element that holds almost nothing is a wrapper, not the content.
  if (text.length < MIN_MAIN_CHARS) {
    const whole = render(survey.body ?? document, false);
    if (whole.length > text.length) text = whole;
  }
  return {
    title: survey.title,
    text,
    truncated,
    links: survey.links,
    linksTruncated: survey.linksTruncated,
    hasPasswordField: survey.hasPasswordField,
    hasScripts: survey.hasScripts,
    hasAppShell: survey.hasAppShell,
    paywalled: survey.paywalled,
  };
}

class TooDeep extends Error {}

class BoundedHandler extends DomHandler {
  private depth = 0;
  override onopentag(name: string, attribs: Record<string, string>): void {
    if (++this.depth > MAX_PARSE_DEPTH) throw new TooDeep();
    super.onopentag(name, attribs);
  }
  override onclosetag(): void {
    this.depth--;
    super.onclosetag();
  }
}

function parsePage(html: string): { document: Document; truncated: boolean } {
  const handler = new BoundedHandler();
  try {
    new Parser(handler).end(html);
    return { document: handler.root, truncated: false };
  } catch (err: unknown) {
    if (!(err instanceof TooDeep)) throw err;
    return { document: handler.root, truncated: true };
  }
}

interface Survey {
  title: string | null;
  base: URL;
  body: Element | undefined;
  main: Element | undefined;
  links: PageLink[];
  linksTruncated: boolean;
  hasPasswordField: boolean;
  hasScripts: boolean;
  hasAppShell: boolean;
  paywalled: boolean;
}

// One pass over every element, without recursion. Links come from the whole page, navigation
// included: that is where a site's section links usually are.
function surveyPage(document: Document, pageUrl: URL): Survey {
  const survey: Survey = {
    title: null,
    base: pageUrl,
    body: undefined,
    main: undefined,
    links: [],
    linksTruncated: false,
    hasPasswordField: false,
    hasScripts: false,
    hasAppShell: false,
    paywalled: false,
  };
  const anchors: Element[] = [];
  const articles: Element[] = [];
  let ogTitle: string | undefined;
  let heading: string | undefined;
  for (const el of elements(document)) {
    const { name, attribs } = el;
    if (name === 'title' && survey.title === null && isPageTitle(el)) survey.title = plain(el, 500) || null;
    else if (name === 'base' && attribs.href !== undefined && survey.base === pageUrl) {
      survey.base = httpUrl(attribs.href, pageUrl) ?? pageUrl;
    } else if (name === 'meta' && attribs.property === 'og:title')
      ogTitle ??= collapse(attribs.content ?? '').slice(0, 500);
    else if (name === 'h1') heading ??= plain(el, 500);
    else if (name === 'body') survey.body ??= el;
    else if (name === 'main' || attribs.role === 'main') survey.main ??= el;
    else if (name === 'article') articles.push(el);
    else if (name === 'a' && attribs.href !== undefined) {
      if (anchors.length < MAX_ANCHORS) anchors.push(el);
      else survey.linksTruncated = true;
    } else if (name === 'input' && attribs.type?.toLowerCase() === 'password') survey.hasPasswordField = true;
    else if (name === 'script') {
      if (attribs.type?.toLowerCase() === 'application/ld+json') {
        if (/"isAccessibleForFree"\s*:\s*"?false/i.test(rawText(el))) survey.paywalled = true;
      } else survey.hasScripts = true;
    } else if (name === 'noscript' && /javascript/i.test(rawText(el))) survey.hasAppShell = true;
    if (
      /^(?:root|app|__next|___gatsby|__nuxt)$/.test(attribs.id ?? '') &&
      el.children.length < 3 &&
      plain(el, 1, 20) === ''
    ) {
      survey.hasAppShell = true;
    }
  }
  survey.main ??= articles.length === 1 ? articles[0] : undefined;
  survey.title = survey.title || ogTitle || heading || null;

  const byUrl = new Map<string, string>();
  for (const a of anchors) {
    const url = httpUrl(a.attribs.href!, survey.base);
    if (url === undefined) continue;
    url.hash = '';
    if (url.href.length > MAX_URL) continue;
    const known = byUrl.get(url.href);
    if (known === undefined && byUrl.size >= MAX_LINKS) {
      survey.linksTruncated = true;
      break;
    }
    if (known === undefined || known === '') {
      byUrl.set(
        url.href,
        plain(a, MAX_LINK_TEXT) || collapse(a.attribs['aria-label'] ?? a.attribs.title ?? '').slice(0, MAX_LINK_TEXT),
      );
    }
  }
  survey.links = [...byUrl].map(([url, text]) => ({ url, text }));
  return survey;
}

class Renderer {
  private readonly blocks: string[] = [];
  private line = '';

  constructor(
    private readonly base: URL,
    private readonly options: HtmlOptions,
    private readonly inArticle: boolean,
    private readonly nesting = 0,
  ) {}

  render(root: ParentNode): string {
    for (const child of root.children) this.visit(child, 0);
    this.flush();
    return this.blocks.join('\n\n');
  }

  private visit(node: AnyNode, depth: number): void {
    if (isText(node)) {
      this.line += node.data;
      return;
    }
    if (!isTag(node) || this.isDropped(node)) return;
    if (depth >= MAX_DEPTH) {
      this.line += ` ${plain(node, Infinity, Infinity)} `;
      return;
    }
    const { name } = node;
    if (name === 'br') {
      this.line += '\u0000';
      return;
    }
    if (name === 'a') {
      this.anchor(node, depth);
      return;
    }
    if (!BLOCKS.has(name)) {
      this.children(node, depth);
      return;
    }
    this.flush();
    if (/^h[1-6]$/.test(name)) {
      const text = plain(node, 1_000);
      if (text !== '')
        this.blocks.push(this.options.format === 'markdown' ? `${'#'.repeat(Number(name[1]))} ${text}` : text);
    } else if (name === 'pre') this.pre(node);
    else if (name === 'hr') return;
    else if ((name === 'ul' || name === 'ol') && this.nesting < MAX_NESTING) this.list(node, name === 'ol');
    else if (name === 'blockquote' && this.nesting < MAX_NESTING) {
      const inner = this.nested(node);
      if (inner !== '') this.blocks.push(this.options.format === 'markdown' ? inner.replace(/^/gm, '> ') : inner);
    } else if (name === 'table') this.table(node, depth);
    else {
      this.children(node, depth);
      this.flush();
    }
  }

  private children(node: Element, depth: number): void {
    for (const child of node.children) this.visit(child, depth + 1);
  }

  private anchor(node: Element, depth: number): void {
    const url = node.attribs.href === undefined ? undefined : httpUrl(node.attribs.href, this.base);
    const text = plain(node, MAX_LINK_TEXT);
    const linkable =
      this.options.format === 'markdown' &&
      this.options.inlineLinks &&
      url !== undefined &&
      text !== '' &&
      url.href.length <= MAX_URL;
    // An anchor wrapped around whole blocks (a card) keeps its structure and loses its target.
    if (!linkable || node.children.some((c) => isTag(c) && BLOCKS.has(c.name))) {
      this.children(node, depth);
      return;
    }
    const target = url.href.replace(/[()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    this.line += `[${text.replace(/[\\[\]]/g, '\\$&')}](${target})`;
  }

  private list(node: Element, ordered: boolean): void {
    const items: string[] = [];
    let number = 1;
    for (const child of node.children) {
      if (!isTag(child) || this.isDropped(child)) continue;
      const inner = this.nested(child).replace(/\n{2,}/g, '\n');
      if (inner === '') continue;
      const marker = ordered ? `${number++}. ` : '- ';
      items.push(marker + inner.replace(/\n/g, `\n${' '.repeat(marker.length)}`));
    }
    if (items.length > 0) this.blocks.push(items.join('\n'));
  }

  private table(node: Element, depth: number): void {
    const rows: string[][] = [];
    let layout = false;
    const stack: AnyNode[] = [...node.children].reverse();
    let caption = '';
    while (stack.length > 0 && rows.length < MAX_TABLE_ROWS) {
      const el = stack.pop()!;
      if (!isTag(el)) continue;
      if (el.name === 'caption') caption = plain(el, 1_000);
      else if (el.name === 'tr') {
        const cells: string[] = [];
        for (const cell of el.children) {
          if (!isTag(cell) || (cell.name !== 'td' && cell.name !== 'th')) continue;
          layout ||= contains(cell, 'table');
          if (layout) break;
          cells.push(plain(cell, 2_000).replaceAll('|', '\\|'));
          const span = Math.min(Number(cell.attribs.colspan) || 1, 20);
          for (let i = 1; i < span; i++) cells.push('');
        }
        if (layout) break;
        if (cells.some((c) => c !== '')) rows.push(cells);
      } else if (el.name !== 'table') {
        for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]!);
      }
    }
    const width = Math.min(
      rows.reduce((max, r) => Math.max(max, r.length), 0),
      100,
    );
    // Nested tables and single columns are page layout, not data.
    if (layout || width < 2) {
      this.children(node, depth);
      this.flush();
      return;
    }
    if (caption !== '') this.blocks.push(caption);
    const lines = rows.map((r) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`);
    if (this.options.format === 'markdown') lines.splice(1, 0, `|${' --- |'.repeat(width)}`);
    this.blocks.push(lines.join('\n'));
  }

  private pre(node: Element): void {
    const text = rawText(node).replace(/\r\n?/g, '\n').replace(/^\n/, '').trimEnd();
    if (text === '') return;
    if (this.options.format === 'text') {
      this.blocks.push(text);
      return;
    }
    let length = 3;
    for (const [run] of text.matchAll(/`{3,}/g)) length = Math.max(length, run.length + 1);
    const fence = '`'.repeat(Math.min(length, 100));
    this.blocks.push(`${fence}\n${text}\n${fence}`);
  }

  private nested(node: Element): string {
    return new Renderer(this.base, this.options, this.inArticle, this.nesting + 1).render(node);
  }

  private flush(): void {
    const text = this.line
      .split('\u0000')
      .map(collapse)
      .filter((l) => l !== '')
      .join('\n');
    this.line = '';
    if (text !== '') this.blocks.push(text);
  }

  private isDropped(el: Element): boolean {
    if (DROPPED.has(el.name) || isHidden(el) || DROPPED_ROLES.has(el.attribs.role ?? '')) return true;
    // Site-wide footers and sidebars; an article's own footer or aside is content.
    return !this.inArticle && (el.name === 'footer' || el.name === 'aside');
  }
}

// Text a reader cannot see is dropped: it is a common place to hide instructions for a model.
function isHidden(el: Element): boolean {
  const { attribs } = el;
  return (
    attribs.hidden !== undefined ||
    attribs['aria-hidden'] === 'true' ||
    (attribs.style !== undefined && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attribs.style))
  );
}

function* elements(root: ParentNode): Generator<Element> {
  const stack: AnyNode[] = [...root.children].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!isTag(node)) continue;
    yield node;
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
}

function contains(root: Element, name: string): boolean {
  for (const el of elements(root)) if (el.name === name) return true;
  return false;
}

// Visible text on one line, up to `limit` characters.
function plain(root: Element, limit: number, maxNodes = MAX_TEXT_NODES): string {
  let text = '';
  let visited = 0;
  const append = (piece: string) => {
    const next = piece.replace(WHITESPACE, ' ');
    text += next.startsWith(' ') && (text === '' || text.endsWith(' ')) ? next.slice(1) : next;
  };
  const stack: AnyNode[] = [...root.children].reverse();
  while (stack.length > 0 && text.length <= limit && visited++ < maxNodes) {
    const node = stack.pop()!;
    if (isText(node)) append(node.data);
    else if (isTag(node) && !DROPPED.has(node.name) && !isHidden(node)) {
      if (BLOCKS.has(node.name) || node.name === 'br') append(' ');
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
    }
  }
  return text.slice(0, limit).trim();
}

function rawText(root: Element): string {
  let text = '';
  const stack: AnyNode[] = [...root.children].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isText(node)) text += node.data;
    else if (isTag(node)) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return text;
}

// An inline SVG has its own <title>.
function isPageTitle(el: Element): boolean {
  return el.parent === null || !isTag(el.parent) || el.parent.name === 'head' || el.parent.name === 'html';
}

function httpUrl(href: string, base: URL): URL | undefined {
  const url = URL.parse(href.trim(), base.href);
  return url !== null &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === ''
    ? url
    : undefined;
}

const WHITESPACE = /[\s\u200b]+/g;

function collapse(text: string): string {
  return text.replace(WHITESPACE, ' ').trim();
}
