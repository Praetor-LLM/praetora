import { describe, expect, it } from 'vitest';
import { DOCS_INDEX, docExists, docsNavigation, loadDoc, resolveDocLink } from './docs';
import { type Block, type Inline, parseMarkdown } from './markdown';

// Every relative path the docs bundle knows, from the same glob the viewer uses.
const ALL = Object.keys(import.meta.glob('../../../docs/**/*.md')).map((k) => k.replace(/^(\.\.\/)+docs\//, ''));

function links(blocks: readonly Block[]): string[] {
  const out: string[] = [];
  const inline = (nodes: readonly Inline[]) => {
    for (const n of nodes) {
      if (n.type === 'link') out.push(n.href);
      if ('children' in n) inline(n.children);
    }
  };
  for (const b of blocks) {
    if (b.type === 'heading' || b.type === 'paragraph') inline(b.children);
    if (b.type === 'table') [...b.head, ...b.rows.flat()].forEach(inline);
    if (b.type === 'list') b.items.forEach((i) => out.push(...links(i.blocks)));
    if (b.type === 'blockquote' || b.type === 'details') out.push(...links(b.blocks));
  }
  return out;
}

const headingIds = (blocks: readonly Block[]): Set<string> => {
  const ids = new Set<string>();
  const walk = (list: readonly Block[]) =>
    list.forEach((b) => {
      if (b.type === 'heading') ids.add(b.id);
      if (b.type === 'list') b.items.forEach((i) => walk(i.blocks));
      if (b.type === 'blockquote' || b.type === 'details') walk(b.blocks);
    });
  walk(blocks);
  return ids;
};

describe('docs bundle', () => {
  it('bundles the repository docs, including the new getting started, guides and reference pages', () => {
    for (const path of [
      DOCS_INDEX,
      'getting-started/quickstart.md',
      'concepts/tenancy.md',
      'guides/byok-credentials.md',
      'guides/performance.md',
      'operations/monitoring.md',
      'reference/api.md',
      'runbooks/stuck-jobs.md',
      'adr/README.md',
    ]) {
      expect(docExists(path), path).toBe(true);
    }
    expect(docExists('../package.json')).toBe(false);
  });

  it('builds the sidebar from the docs index', () => {
    const nav = docsNavigation();
    expect(nav.map((g) => g.title)).toEqual(
      expect.arrayContaining(['Start', 'Getting started', 'Concepts', 'Guides', 'Reference', 'Design and internals']),
    );
    expect(nav.find((g) => g.title === 'Getting started')?.items.map((i) => i.path)).toEqual(
      expect.arrayContaining([
        'local-walkthrough.md',
        'getting-started/installation.md',
        'getting-started/quickstart.md',
      ]),
    );
    expect(nav.find((g) => g.title === 'Concepts')?.items.map((i) => i.path)).toContain('organizations.md');
    const guides = nav.find((g) => g.title === 'Guides');
    expect(guides?.items).toContainEqual({ path: 'guides/performance.md', label: 'Performance and load tests' });
    expect(guides?.items).toContainEqual({ path: 'guides/byok-credentials.md', label: 'Bring your own key (BYOK)' });
    // Every sidebar entry opens a bundled document.
    expect(nav.flatMap((g) => g.items).every((i) => docExists(i.path))).toBe(true);
  });

  it('parses every document, and every link between docs resolves to a document and section', async () => {
    const broken: string[] = [];
    const cache = new Map<string, Set<string>>();
    const ids = async (path: string) => {
      if (!cache.has(path)) cache.set(path, headingIds(parseMarkdown(await loadDoc(path))));
      return cache.get(path) ?? new Set<string>();
    };
    for (const path of [DOCS_INDEX, ...ALL.filter((p) => p !== DOCS_INDEX)]) {
      const blocks = parseMarkdown(await loadDoc(path));
      expect(blocks.length, path).toBeGreaterThan(0);
      // Only the user documentation is held to "every anchor resolves"; older design notes may
      // link to code or sections GitHub renders differently.
      if (!/^(README\.md|getting-started|concepts|guides|reference)\b/.test(path)) continue;
      for (const href of links(blocks)) {
        const target = resolveDocLink(path, href);
        if (target.kind === 'none') broken.push(`${path}: ${href}`);
        if (target.kind === 'file' && target.path.startsWith('docs/') && target.path.endsWith('.md')) {
          broken.push(`${path}: ${href}`);
        }
        if (target.kind === 'doc' && target.section !== null && !(await ids(target.path)).has(target.section)) {
          broken.push(`${path}: ${href}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});

describe('doc link resolution', () => {
  it('resolves relative, section and index links to documents', () => {
    expect(resolveDocLink('guides/prompts.md', '../concepts/tenancy.md#access-grants')).toEqual({
      kind: 'doc',
      path: 'concepts/tenancy.md',
      section: 'access-grants',
    });
    expect(resolveDocLink('guides/prompts.md', '#api')).toEqual({
      kind: 'doc',
      path: 'guides/prompts.md',
      section: 'api',
    });
    expect(resolveDocLink('README.md', 'runbooks/')).toEqual({
      kind: 'doc',
      path: 'runbooks/README.md',
      section: null,
    });
  });

  it('shows files outside docs/ as repository paths, and refuses unsafe schemes', () => {
    expect(resolveDocLink('guides/deployment.md', '../../render.yaml')).toEqual({ kind: 'file', path: 'render.yaml' });
    expect(resolveDocLink('README.md', '../SECURITY.md')).toEqual({ kind: 'file', path: 'SECURITY.md' });
    expect(resolveDocLink('README.md', 'https://example.com/x')).toEqual({
      kind: 'external',
      href: 'https://example.com/x',
    });
    expect(resolveDocLink('README.md', 'javascript:alert(1)')).toEqual({ kind: 'none' });
    expect(resolveDocLink('README.md', 'JaVaScRiPt:alert(1)')).toEqual({ kind: 'none' });
    expect(resolveDocLink('README.md', 'data:text/html,x')).toEqual({ kind: 'none' });
    expect(resolveDocLink('README.md', '//evil.example/x')).toEqual({ kind: 'none' });
  });
});
