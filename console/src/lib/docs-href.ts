// Console routes for the documentation viewer. Kept apart from docs.ts so pages can link to a
// document without pulling the bundled docs into the main chunk.

export const DOCS_INDEX = 'README.md';

export function docsHref(path: string, section: string | null = null): string {
  const base = path === DOCS_INDEX ? '/docs' : `/docs/${path}`;
  return section === null ? base : `${base}?section=${encodeURIComponent(section)}`;
}
