import { DOCS_INDEX } from './docs-href';
import { type Block, parseMarkdown, plainText } from './markdown';

export { DOCS_INDEX };

// Include all guides and operations pages from the repository at build time. The console reads
// these files directly. The index (docs/README.md) is bundled with the page; every other document is
// a separate chunk, loaded when opened.
const INDEX_SOURCE: string =
  Object.values(
    import.meta.glob<string>('../../../docs/README.md', { query: '?raw', import: 'default', eager: true }),
  )[0] ?? '# Documentation\n';

const LOADERS: Record<string, () => Promise<string>> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>(['../../../docs/**/*.md', '!../../../docs/README.md'], {
      query: '?raw',
      import: 'default',
    }),
  ).map(([key, load]) => [key.replace(/^(\.\.\/)+docs\//, ''), load]),
);

export function docExists(path: string): boolean {
  return path === DOCS_INDEX || path in LOADERS;
}

export async function loadDoc(path: string): Promise<string> {
  if (path === DOCS_INDEX) return INDEX_SOURCE;
  const load = LOADERS[path];
  if (!load) throw new Error('Document not found');
  return load();
}

export function docTitle(blocks: readonly Block[], path: string): string {
  const h1 = blocks.find((b) => b.type === 'heading' && b.level === 1);
  return h1?.type === 'heading' ? plainText(h1.children) : path;
}

// Where a link in a document leads:
// - "doc": another bundled document (and optional section), opened in the console;
// - "external": an http(s) or mailto URL, opened in a new tab;
// - "file": a repository file the console doesn't bundle, shown as its path;
// - "none": anything else (e.g. javascript: URLs), rendered as plain text.
export type ResolvedLink =
  | { readonly kind: 'doc'; readonly path: string; readonly section: string | null }
  | { readonly kind: 'external'; readonly href: string }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'none' };

export function resolveDocLink(currentPath: string, href: string): ResolvedLink {
  if (/^(https?:|mailto:)/i.test(href)) return { kind: 'external', href };
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return { kind: 'none' };
  const hashAt = href.indexOf('#');
  const target = hashAt === -1 ? href : href.slice(0, hashAt);
  const section = hashAt === -1 ? null : decodeURIComponent(href.slice(hashAt + 1)) || null;
  if (target === '') return { kind: 'doc', path: currentPath, section };

  const segments = currentPath.split('/').slice(0, -1);
  for (const part of decodeURIComponent(target).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return { kind: 'file', path: repoPath(currentPath, target) };
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  let path = segments.join('/');
  if (target.endsWith('/') || path === '') path = path === '' ? DOCS_INDEX : `${path}/README.md`;
  if (docExists(path)) return { kind: 'doc', path, section };
  return { kind: 'file', path: `docs/${path}` };
}

// Repository-relative path of a link that leaves docs/ (e.g. "../../render.yaml").
function repoPath(currentPath: string, target: string): string {
  const segments = ['docs', ...currentPath.split('/').slice(0, -1)];
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') segments.pop();
    else segments.push(part);
  }
  return segments.join('/');
}

export interface DocsNavGroup {
  readonly title: string;
  readonly items: readonly { readonly path: string; readonly label: string }[];
}

// The docs sidebar is the docs index itself: each "##" section of docs/README.md becomes a group
// holding the documents it links to, so the console and the repository index never drift.
export function docsNavigation(): DocsNavGroup[] {
  const groups: { title: string; items: { path: string; label: string }[] }[] = [
    { title: 'Start', items: [{ path: DOCS_INDEX, label: 'Documentation home' }] },
  ];
  const seen = new Set<string>([DOCS_INDEX]);
  const visit = (blocks: readonly Block[], add: (path: string, label: string) => void) => {
    for (const block of blocks) {
      const inlineLists =
        block.type === 'paragraph'
          ? [block.children]
          : block.type === 'table'
            ? block.rows.flat()
            : block.type === 'list'
              ? []
              : [];
      if (block.type === 'list') block.items.forEach((item) => visit(item.blocks, add));
      for (const inlines of inlineLists) {
        for (const node of inlines) {
          if (node.type !== 'link') continue;
          const link = resolveDocLink(DOCS_INDEX, node.href);
          if (link.kind === 'doc' && link.section === null) add(link.path, plainText(node.children));
        }
      }
    }
  };
  let current: { title: string; items: { path: string; label: string }[] } | null = null;
  for (const block of parseMarkdown(INDEX_SOURCE)) {
    if (block.type === 'heading' && block.level === 2) {
      current = { title: plainText(block.children), items: [] };
      groups.push(current);
      continue;
    }
    const group = current;
    if (!group) continue;
    visit([block], (path, label) => {
      if (seen.has(path)) return;
      seen.add(path);
      group.items.push({ path, label });
    });
  }
  return groups.filter((g) => g.items.length > 0);
}
