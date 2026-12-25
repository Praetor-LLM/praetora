// A small Markdown parser for the in-console docs viewer. It covers the GitHub-flavoured subset
// the repository docs use (headings, paragraphs, emphasis, code, links, lists with tasks, tables,
// block quotes with GitHub alerts, <details>, rules) and returns a tree that the renderer turns
// into React elements. Raw HTML is never passed through: unknown tags are dropped or shown as
// text, so rendering stays injection-free (ADR 0019).

export type Inline =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'code'; readonly text: string }
  | { readonly type: 'strong' | 'em' | 'del'; readonly children: readonly Inline[] }
  | { readonly type: 'link'; readonly href: string; readonly children: readonly Inline[] }
  | { readonly type: 'image'; readonly src: string; readonly alt: string }
  | { readonly type: 'break' };

export type Align = 'left' | 'center' | 'right' | null;
export type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

export interface ListItem {
  readonly checked: boolean | null;
  readonly blocks: readonly Block[];
}

export type Block =
  | { readonly type: 'heading'; readonly level: number; readonly id: string; readonly children: readonly Inline[] }
  | { readonly type: 'paragraph'; readonly children: readonly Inline[] }
  | { readonly type: 'code'; readonly lang: string; readonly text: string }
  | { readonly type: 'list'; readonly ordered: boolean; readonly start: number; readonly items: readonly ListItem[] }
  | { readonly type: 'blockquote'; readonly alert: AlertKind | null; readonly blocks: readonly Block[] }
  | {
      readonly type: 'table';
      readonly align: readonly Align[];
      readonly head: readonly (readonly Inline[])[];
      readonly rows: readonly (readonly (readonly Inline[])[])[];
    }
  | { readonly type: 'details'; readonly summary: readonly Inline[]; readonly blocks: readonly Block[] }
  | { readonly type: 'hr' };

const FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const LIST_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:( +)(.*)|\s*)$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const ALERT = /^\[!(note|tip|important|warning|caution)\]\s*$/i;
const HTML_LINE = /^\s*<\/?[a-zA-Z][^>]*>\s*$/;

// GitHub's heading anchor: lower case, punctuation removed, spaces to hyphens.
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\- _]/gu, '')
    .replace(/ /g, '-');
}

export function plainText(inlines: readonly Inline[]): string {
  return inlines
    .map((n) => {
      switch (n.type) {
        case 'text':
        case 'code':
          return n.text;
        case 'image':
          return n.alt;
        case 'break':
          return ' ';
        default:
          return plainText(n.children);
      }
    })
    .join('');
}

export function parseMarkdown(source: string): Block[] {
  const slugs = new Map<string, number>();
  const uniqueSlug = (text: string): string => {
    const base = slugify(text);
    const seen = slugs.get(base) ?? 0;
    slugs.set(base, seen + 1);
    return seen === 0 ? base : `${base}-${seen}`;
  };
  return parseBlocks(source.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), uniqueSlug);
}

const isBlank = (line: string | undefined): boolean => line === undefined || line.trim() === '';
const indentOf = (line: string): number => line.length - line.trimStart().length;

function startsBlock(line: string): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    HR.test(line) ||
    QUOTE.test(line) ||
    /^ {0,3}([-*+]|1[.)]) +\S/.test(line) ||
    /^\s*<\/?details>/i.test(line)
  );
}

function parseBlocks(lines: readonly string[], slug: (text: string) => string): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (isBlank(line)) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const [, indent = '', marker = '', lang = ''] = fence;
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const l = lines[i] ?? '';
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l);
        if (close?.[1] && close[1][0] === marker[0] && close[1].length >= marker.length) break;
        body.push(l.slice(Math.min(indent.length, indentOf(l))));
        i++;
      }
      i++; // closing fence (or end of input)
      blocks.push({ type: 'code', lang: lang.toLowerCase(), text: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const children = parseInline(heading[2] ?? '');
      blocks.push({ type: 'heading', level: heading[1]?.length ?? 1, id: slug(plainText(children)), children });
      i++;
      continue;
    }

    if (HR.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    if (/^\s*<details>/i.test(line)) {
      let depth = 0;
      const inner: string[] = [];
      let summary: Inline[] = [];
      for (; i < lines.length; i++) {
        const l = lines[i] ?? '';
        if (/<details>/i.test(l)) depth++;
        if (/<\/details>/i.test(l)) depth--;
        const s = /<summary>(.*)<\/summary>/i.exec(l);
        if (s && depth === 1 && summary.length === 0) summary = parseInline(s[1] ?? '');
        else if (!(depth === 1 && /^\s*<details>\s*$/i.test(l)) && depth > 0) inner.push(l);
        if (depth === 0) break;
      }
      i++;
      blocks.push({ type: 'details', summary, blocks: parseBlocks(inner, slug) });
      continue;
    }

    if (/^\s*<!--/.test(line)) {
      while (i < lines.length && !(lines[i] ?? '').includes('-->')) i++;
      i++;
      continue;
    }

    if (HTML_LINE.test(line)) {
      i++; // Layout-only HTML (e.g. <div align="center">) carries no content worth rendering.
      continue;
    }

    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? '')) {
        inner.push(QUOTE.exec(lines[i] ?? '')?.[1] ?? '');
        i++;
      }
      const alert = ALERT.exec(inner[0]?.trim() ?? '');
      if (alert) inner.shift();
      blocks.push({
        type: 'blockquote',
        alert: alert ? ((alert[1] ?? 'note').toLowerCase() as AlertKind) : null,
        blocks: parseBlocks(inner, slug),
      });
      continue;
    }

    if (line.includes('|') && TABLE_SEPARATOR.test(lines[i + 1] ?? '') && (lines[i + 1] ?? '').includes('-')) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1] ?? '').map((cell): Align => {
        const c = cell.trim();
        if (c.startsWith(':') && c.endsWith(':')) return 'center';
        if (c.endsWith(':')) return 'right';
        if (c.startsWith(':')) return 'left';
        return null;
      });
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && !isBlank(lines[i]) && (lines[i] ?? '').includes('|')) {
        const cells = splitRow(lines[i] ?? '');
        rows.push(head.map((_, c) => parseInline(cells[c] ?? '')));
        i++;
      }
      blocks.push({ type: 'table', align, head: head.map((c) => parseInline(c)), rows });
      continue;
    }

    if (LIST_ITEM.test(line)) {
      i = parseList(lines, i, blocks, slug);
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && !isBlank(lines[i]) && (para.length === 0 || !startsBlock(lines[i] ?? ''))) {
      para.push(lines[i] ?? '');
      i++;
    }
    blocks.push({ type: 'paragraph', children: parseInline(para.map((l) => l.trim()).join('\n')) });
  }
  return blocks;
}

// Splits a table row on unescaped pipes. GitHub turns "\|" into "|" in a cell, even inside code.
function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let k = 0; k < row.length; k++) {
    const ch = row[k];
    if (ch === '\\' && row[k + 1] === '|') {
      current += '|';
      k++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseList(lines: readonly string[], start: number, out: Block[], slug: (text: string) => string): number {
  const first = LIST_ITEM.exec(lines[start] ?? '');
  const ordered = /\d/.test(first?.[2] ?? '');
  const startNumber = ordered ? Number.parseInt(first?.[2] ?? '1', 10) : 1;
  const items: ListItem[] = [];
  let i = start;
  while (i < lines.length) {
    const m = LIST_ITEM.exec(lines[i] ?? '');
    if (!m || /\d/.test(m[2] ?? '') !== ordered) break;
    const indent = m[1]?.length ?? 0;
    const markerWidth = m[2]?.length ?? 1;
    const spaces = m[3]?.length ?? 1;
    const contentOffset = indent + markerWidth + (spaces > 4 ? 1 : spaces);
    const itemLines: string[] = [m[4] ?? ''];
    i++;
    while (i < lines.length) {
      const l = lines[i] ?? '';
      if (isBlank(l)) {
        let next = i + 1;
        while (next < lines.length && isBlank(lines[next])) next++;
        if (next < lines.length && indentOf(lines[next] ?? '') >= contentOffset) {
          for (; i < next; i++) itemLines.push('');
          continue;
        }
        break;
      }
      if (indentOf(l) >= contentOffset) {
        itemLines.push(l.slice(contentOffset));
        i++;
        continue;
      }
      if (LIST_ITEM.test(l) || startsBlock(l) || isBlank(itemLines[itemLines.length - 1])) break;
      itemLines.push(l.trim()); // lazy paragraph continuation
      i++;
    }
    let checked: boolean | null = null;
    const task = /^\[([ xX])\]\s+/.exec(itemLines[0] ?? '');
    if (task) {
      checked = task[1] !== ' ';
      itemLines[0] = (itemLines[0] ?? '').slice(task[0].length);
    }
    items.push({ checked, blocks: parseBlocks(itemLines, slug) });

    // A blank line may separate items of the same (loose) list.
    let next = i;
    while (next < lines.length && isBlank(lines[next])) next++;
    const sibling = LIST_ITEM.exec(lines[next] ?? '');
    if (sibling && /\d/.test(sibling[2] ?? '') === ordered && (sibling[1]?.length ?? 0) <= indent + 1) i = next;
    else break;
  }
  out.push({ type: 'list', ordered, start: startNumber, items });
  return i;
}

const PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const BARE_URL = /^https?:\/\/[^\s<]*[^\s<.,:;"')\]*_]/;

// Index of the closing delimiter, skipping code spans and escapes, or -1.
function findClosing(s: string, from: number, delim: string): number {
  for (let k = from; k < s.length; k++) {
    const ch = s[k];
    if (ch === '\\') {
      k++;
      continue;
    }
    if (ch === '`') {
      const run = /^`+/.exec(s.slice(k))?.[0] ?? '`';
      const end = s.indexOf(run, k + run.length);
      if (end !== -1) k = end + run.length - 1;
      continue;
    }
    if (s.startsWith(delim, k) && k > from && !/\s/.test(s[k - 1] ?? '')) {
      if (delim.length === 1 && s[k + 1] === delim) {
        k++;
        continue;
      }
      if (delim === '_' && /[\p{L}\p{N}]/u.test(s[k + 1] ?? '')) continue;
      return k;
    }
  }
  return -1;
}

// Index of the bracket that closes the one at `open`, or -1.
function matchBracket(s: string, open: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let k = open; k < s.length; k++) {
    const ch = s[k];
    if (ch === '\\') {
      k++;
      continue;
    }
    if (ch === '`' && openCh === '[') {
      const run = /^`+/.exec(s.slice(k))?.[0] ?? '`';
      const end = s.indexOf(run, k + run.length);
      if (end !== -1) k = end + run.length - 1;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return k;
  }
  return -1;
}

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let text = '';
  const flush = () => {
    if (text !== '') out.push({ type: 'text', text });
    text = '';
  };
  let k = 0;
  while (k < s.length) {
    const ch = s[k] ?? '';
    const rest = s.slice(k);

    if (ch === '\\' && PUNCTUATION.test(s[k + 1] ?? '')) {
      text += s[k + 1];
      k += 2;
      continue;
    }
    if (ch === '\\' && s[k + 1] === '\n') {
      flush();
      out.push({ type: 'break' });
      k += 2;
      continue;
    }
    if (ch === '\n') {
      if (text.endsWith('  ')) {
        text = text.trimEnd();
        flush();
        out.push({ type: 'break' });
      } else {
        text = text.trimEnd() + ' ';
      }
      k++;
      continue;
    }
    if (ch === '`') {
      const run = /^`+/.exec(rest)?.[0] ?? '`';
      const end = s.indexOf(run, k + run.length);
      if (end !== -1 && s[end + run.length] !== '`') {
        let code = s.slice(k + run.length, end).replace(/\n/g, ' ');
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1);
        flush();
        out.push({ type: 'code', text: code });
        k = end + run.length;
        continue;
      }
      text += run;
      k += run.length;
      continue;
    }
    if (ch === '!' && s[k + 1] === '[') {
      const close = matchBracket(s, k + 1, '[', ']');
      if (close !== -1 && s[close + 1] === '(') {
        const end = matchBracket(s, close + 1, '(', ')');
        if (end !== -1) {
          flush();
          out.push({ type: 'image', alt: s.slice(k + 2, close), src: linkTarget(s.slice(close + 2, end)) });
          k = end + 1;
          continue;
        }
      }
    }
    if (ch === '[') {
      const close = matchBracket(s, k, '[', ']');
      if (close !== -1 && s[close + 1] === '(') {
        const end = matchBracket(s, close + 1, '(', ')');
        if (end !== -1) {
          flush();
          out.push({
            type: 'link',
            href: linkTarget(s.slice(close + 2, end)),
            children: parseInline(s.slice(k + 1, close)),
          });
          k = end + 1;
          continue;
        }
      }
    }
    if (ch === '<') {
      const auto = /^<(https?:\/\/[^\s>]+|mailto:[^\s>]+)>/.exec(rest);
      if (auto?.[1]) {
        flush();
        out.push({ type: 'link', href: auto[1], children: [{ type: 'text', text: auto[1].replace(/^mailto:/, '') }] });
        k += auto[0].length;
        continue;
      }
      const br = /^<br\s*\/?>/i.exec(rest);
      if (br) {
        flush();
        out.push({ type: 'break' });
        k += br[0].length;
        continue;
      }
    }
    if (ch === 'h' && (k === 0 || /[\s(]/.test(s[k - 1] ?? ''))) {
      const url = BARE_URL.exec(rest);
      if (url) {
        flush();
        out.push({ type: 'link', href: url[0], children: [{ type: 'text', text: url[0] }] });
        k += url[0].length;
        continue;
      }
    }
    const strong = /^(\*\*|__)(?=\S)/.exec(rest);
    if (strong?.[1] && (strong[1] === '**' || !/[\p{L}\p{N}]/u.test(s[k - 1] ?? ''))) {
      const end = findClosing(s, k + 2, strong[1]);
      if (end !== -1) {
        flush();
        out.push({ type: 'strong', children: parseInline(s.slice(k + 2, end)) });
        k = end + 2;
        continue;
      }
    }
    if (rest.startsWith('~~') && !/\s/.test(s[k + 2] ?? ' ')) {
      const end = findClosing(s, k + 2, '~~');
      if (end !== -1) {
        flush();
        out.push({ type: 'del', children: parseInline(s.slice(k + 2, end)) });
        k = end + 2;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && !/\s/.test(s[k + 1] ?? ' ') && s[k + 1] !== ch) {
      if (ch === '*' || !/[\p{L}\p{N}]/u.test(s[k - 1] ?? '')) {
        const end = findClosing(s, k + 1, ch);
        if (end !== -1) {
          flush();
          out.push({ type: 'em', children: parseInline(s.slice(k + 1, end)) });
          k = end + 1;
          continue;
        }
      }
    }
    text += ch;
    k++;
  }
  flush();
  return out;
}

// `url "title"` or `<url>` → url.
function linkTarget(raw: string): string {
  const trimmed = raw.trim();
  const angle = /^<([^>]*)>/.exec(trimmed);
  if (angle) return angle[1] ?? '';
  return trimmed.split(/\s+/)[0] ?? '';
}
