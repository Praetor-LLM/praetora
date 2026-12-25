import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { Page } from '../../layout/Shell';
import { useLoad } from '../../lib/useLoad';
import { docExists, docsNavigation, docTitle, loadDoc, resolveDocLink } from '../../lib/docs';
import { DOCS_INDEX, docsHref } from '../../lib/docs-href';
import { type Block, parseMarkdown, plainText } from '../../lib/markdown';
import { Icon } from '../../ui/Icon';
import { Markdown } from '../../ui/Markdown';
import { Card, Empty, ErrorState, Loading } from '../../ui/primitives';

// Product documentation (docs/ in the repository), rendered in the console. Paths are relative to
// docs/, e.g. #/docs/guides/byok-credentials.md; a section is ?section=<heading id>.
export function Docs() {
  const params = useParams();
  const path = params['*'] === undefined || params['*'] === '' ? DOCS_INDEX : params['*'];
  const [search] = useSearchParams();
  const section = search.get('section');
  const [filter, setFilter] = useState('');
  const nav = useMemo(() => docsNavigation(), []);
  const doc = useLoad(async () => ({ path, blocks: parseMarkdown(await loadDoc(path)) }), [path]);
  const ready = !doc.loading && doc.data?.path === path;
  useEffect(() => {
    if (!ready) return;
    const target = section === null ? null : document.getElementById(`md-${section}`);
    if (target) target.scrollIntoView?.({ block: 'start' });
    else if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
  }, [ready, path, section]);

  const query = filter.trim().toLowerCase();
  const groups = nav
    .map((g) => ({
      ...g,
      items: g.items.filter(
        (item) => query === '' || `${g.title} ${item.label} ${item.path}`.toLowerCase().includes(query),
      ),
    }))
    .filter((g) => g.items.length > 0);

  const blocks: readonly Block[] = ready ? (doc.data?.blocks ?? []) : [];
  const title = ready ? docTitle(blocks, path) : 'Documentation';
  const toc = blocks.filter((b) => b.type === 'heading' && b.level === 2);

  return (
    <Page title="Docs" subtitle={<span className="mono">docs/{path}</span>}>
      <div className="docs-layout">
        <nav className="docs-nav" aria-label="Documentation">
          <div className="search docs-filter">
            <Icon name="search" size={15} />
            <input
              className="input"
              placeholder="Filter docs"
              aria-label="Filter docs"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          {groups.map((g) => (
            <div key={g.title} className="docs-group">
              <div className="docs-group-title">{g.title}</div>
              {g.items.map((item) => (
                <Link
                  key={item.path}
                  to={docsHref(item.path)}
                  className={item.path === path ? 'docs-link active' : 'docs-link'}
                  aria-current={item.path === path ? 'page' : undefined}
                >
                  {item.label}
                </Link>
              ))}
            </div>
          ))}
          {groups.length === 0 && <p className="muted small">No documents match.</p>}
        </nav>

        <article className="docs-article" aria-label={title}>
          <Card>
            {!docExists(path) ? (
              <Empty icon="book" title="Document not found">
                <Link to={docsHref(DOCS_INDEX)}>Go to the documentation home</Link>
              </Empty>
            ) : doc.error !== undefined && !doc.loading ? (
              <ErrorState error={doc.error} onRetry={doc.reload} />
            ) : !ready ? (
              <Loading rows={6} />
            ) : (
              <Markdown
                blocks={blocks}
                resolve={(href) => resolveDocLink(path, href)}
                docHref={(target, s) => docsHref(target === '' ? path : target, s)}
              />
            )}
          </Card>
        </article>

        {toc.length > 1 && (
          <aside className="docs-toc" aria-label="On this page">
            <div className="docs-group-title">On this page</div>
            {toc.map((h) =>
              h.type === 'heading' ? (
                <Link
                  key={h.id}
                  to={docsHref(path, h.id)}
                  className={h.id === section ? 'docs-link active' : 'docs-link'}
                >
                  {plainText(h.children)}
                </Link>
              ) : null,
            )}
          </aside>
        )}
      </div>
    </Page>
  );
}
