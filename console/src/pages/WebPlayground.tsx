import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { endpoints } from '../api/endpoints';
import {
  type CapabilitySummary,
  type ModelSummary,
  SEARCH_FRESHNESS,
  SEARCH_PROVIDERS,
  type SearchFreshness,
  type SearchProvider,
  type WebAnswerRequest,
  type WebAnswerResponse,
  type WebFetchRequest,
  type WebFetchResponse,
  type WebPage,
  type WebSearchFilters,
  type WebSearchRequest,
  type WebSearchResponse,
} from '../api/types';
import { humanize, num } from '../lib/format';
import { useSession } from '../session';
import { Icon } from '../ui/Icon';
import { Badge, Callout, Card, Empty, ErrorState, Field, Json, Segmented, StatusBadge, Tabs } from '../ui/primitives';
import { WithCitations } from '../ui/WithCitations';

type WebRequest =
  | { readonly kind: 'search'; readonly body: WebSearchRequest }
  | { readonly kind: 'fetch'; readonly body: WebFetchRequest }
  | { readonly kind: 'answer'; readonly body: WebAnswerRequest };

type WebResult =
  | { readonly kind: 'search'; readonly data: WebSearchResponse }
  | { readonly kind: 'fetch'; readonly data: WebFetchResponse }
  | { readonly kind: 'answer'; readonly data: WebAnswerResponse };

// The question is also the search query unless one is given; the API caps a query at 400 characters.
const MAX_QUERY = 400;

const words = (text: string) => text.split(/[\s,]+/).filter(Boolean);

// web.search, web.fetch and web.answer (ADR 0032). Queries, URLs and page text stay in this page's
// state, like prompts. Results come from the public web: they are shown as text, never as markup.
export function WebPlayground({
  capability,
  models,
  searchAvailable,
  redactionRequired,
}: {
  capability: CapabilitySummary;
  models: readonly ModelSummary[] | null;
  searchAvailable: boolean;
  redactionRequired: boolean;
}) {
  const { api } = useSession();
  const kind = capability.operation;
  const [query, setQuery] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [maxResults, setMaxResults] = useState(10);
  const [maxSources, setMaxSources] = useState(4);
  const [model, setModel] = useState('');
  const [includeDomains, setIncludeDomains] = useState('');
  const [excludeDomains, setExcludeDomains] = useState('');
  const [language, setLanguage] = useState('');
  const [region, setRegion] = useState('');
  const [freshness, setFreshness] = useState<SearchFreshness | ''>('');
  const [provider, setProvider] = useState<SearchProvider | ''>('');
  const [urls, setUrls] = useState('');
  const [format, setFormat] = useState<'markdown' | 'text'>('markdown');
  const [includeLinks, setIncludeLinks] = useState(true);
  const [maxTextChars, setMaxTextChars] = useState('');
  const [timeoutMs, setTimeoutMs] = useState('');

  const [result, setResult] = useState<WebResult | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const [tab, setTab] = useState<'output' | 'json'>('output');
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const build = (): { request?: WebRequest; problem?: string } => {
    if (kind === 'fetch') {
      const list = urls
        .split('\n')
        .map((u) => u.trim())
        .filter(Boolean);
      if (list.length === 0) return { problem: 'Add at least one URL' };
      return {
        request: {
          kind,
          body: {
            urls: list,
            format,
            includeLinks,
            ...(maxTextChars !== '' && { maxTextChars: Number(maxTextChars) }),
            ...(timeoutMs !== '' && { timeoutMs: Number(timeoutMs) }),
          },
        },
      };
    }
    const filters: WebSearchFilters = {
      ...(words(includeDomains).length > 0 && { includeDomains: words(includeDomains) }),
      ...(words(excludeDomains).length > 0 && { excludeDomains: words(excludeDomains) }),
      ...(language !== '' && { language }),
      ...(region !== '' && { region }),
      ...(freshness !== '' && { freshness }),
      ...(provider !== '' && { provider }),
    };
    const text = query.trim();
    if (kind === 'search') {
      if (text === '') return { problem: 'Enter a query' };
      return { request: { kind, body: { query: text, maxResults, ...filters } } };
    }
    if (kind === 'answer') {
      if (text === '') return { problem: 'Enter a question' };
      const search = searchQuery.trim();
      if (search === '' && text.length > MAX_QUERY)
        return { problem: `Add a search query: the question is longer than ${MAX_QUERY} characters` };
      return {
        request: {
          kind,
          body: {
            question: text,
            ...(search !== '' && { searchQuery: search }),
            maxSources,
            ...(model !== '' && { model }),
            ...filters,
          },
        },
      };
    }
    return { problem: 'This console version cannot run this capability' };
  };
  const { request, problem } = build();

  const send = async (r: WebRequest, signal: AbortSignal): Promise<WebResult> => {
    if (r.kind === 'search') return { kind: r.kind, data: await endpoints.webSearch(api, r.body, signal) };
    if (r.kind === 'fetch') return { kind: r.kind, data: await endpoints.webFetch(api, r.body, signal) };
    return { kind: r.kind, data: await endpoints.webAnswer(api, r.body, signal) };
  };

  const run = async (e: FormEvent) => {
    e.preventDefault();
    if (!request || pending) return;
    const controller = new AbortController();
    abort.current = controller;
    setPending(true);
    setError(undefined);
    setResult(null);
    try {
      setResult(await send(request, controller.signal));
      setTab('output');
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="grid g-2">
      <Card title="Request" hint={<span className="mono">POST {capability.endpoint}</span>}>
        <form className="stack" style={{ gap: 14 }} onSubmit={(e) => void run(e)}>
          <div className="row small muted">
            <StatusBadge status={capability.status} />v{capability.version} · {capability.description}
          </div>
          {kind === 'fetch' && !searchAvailable && (
            <Callout>
              Web search and web answers are not available on this deployment: they need the LiteLLM gateway.
            </Callout>
          )}
          {kind !== 'fetch' && redactionRequired && (
            <Callout tone="warn">
              This product requires PII redaction, which web search does not support, so the request will be refused.
            </Callout>
          )}

          {kind === 'fetch' && (
            <>
              <Field
                label="URLs"
                hint="One public http(s) page or PDF per line, up to the deployment's limit (5 by default)."
              >
                <textarea
                  className="textarea"
                  rows={4}
                  value={urls}
                  placeholder="https://www.example.com/"
                  onChange={(e) => setUrls(e.target.value)}
                />
              </Field>
              <Segmented
                label="Text format"
                value={format}
                onChange={setFormat}
                options={[
                  { value: 'markdown', label: 'Markdown' },
                  { value: 'text', label: 'Plain text' },
                ]}
              />
              <label className="check">
                <input type="checkbox" checked={includeLinks} onChange={(e) => setIncludeLinks(e.target.checked)} />
                Return the page's links
              </label>
            </>
          )}
          {kind === 'search' && (
            <>
              <Field label="Query">
                <textarea
                  className="textarea"
                  rows={2}
                  maxLength={MAX_QUERY}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </Field>
              <Field label={`Results: up to ${maxResults}`}>
                <input
                  type="range"
                  min={1}
                  max={20}
                  value={maxResults}
                  onChange={(e) => setMaxResults(Number(e.target.value))}
                />
              </Field>
            </>
          )}
          {kind === 'answer' && (
            <>
              <Field label="Question" hint="Counts as up to three requests: search, page fetch and generation.">
                <textarea
                  className="textarea"
                  rows={3}
                  maxLength={2000}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </Field>
              <Field label="Search query" hint="Optional: what to search for, when it differs from the question.">
                <input
                  className="input"
                  maxLength={MAX_QUERY}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </Field>
              <div className="form-grid">
                <Field label={`Pages to read: up to ${maxSources}`}>
                  <input
                    type="range"
                    min={1}
                    max={5}
                    value={maxSources}
                    onChange={(e) => setMaxSources(Number(e.target.value))}
                  />
                </Field>
                <Field label="Model">
                  {models === null ? (
                    <input
                      className="input"
                      value={model}
                      placeholder="provider/model (optional)"
                      onChange={(e) => setModel(e.target.value.trim())}
                    />
                  ) : (
                    <select className="select" value={model} onChange={(e) => setModel(e.target.value)}>
                      <option value="">Policy default</option>
                      {models
                        .filter((m) => m.capabilities.includes('chat'))
                        .map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.id}
                          </option>
                        ))}
                    </select>
                  )}
                </Field>
              </div>
            </>
          )}

          <details>
            <summary className="strong" style={{ cursor: 'pointer' }}>
              {kind === 'fetch' ? 'Limits' : 'Filters'}
            </summary>
            <div className="form-grid" style={{ marginTop: 12 }}>
              {kind === 'fetch' ? (
                <>
                  <Field label="Max characters per page" hint="1,000 – 500,000; 100,000 by default">
                    <input
                      className="input"
                      type="number"
                      min={1000}
                      max={500000}
                      value={maxTextChars}
                      onChange={(e) => setMaxTextChars(e.target.value)}
                    />
                  </Field>
                  <Field label="Timeout (ms)" hint="1,000 – 120,000; 45,000 by default">
                    <input
                      className="input"
                      type="number"
                      min={1000}
                      max={120000}
                      value={timeoutMs}
                      onChange={(e) => setTimeoutMs(e.target.value)}
                    />
                  </Field>
                </>
              ) : (
                <>
                  <Field label="Only these domains" hint="Separate with spaces; subdomains are included">
                    <input
                      className="input"
                      value={includeDomains}
                      placeholder="example.edu"
                      onChange={(e) => setIncludeDomains(e.target.value)}
                    />
                  </Field>
                  <Field label="Never these domains">
                    <input
                      className="input"
                      value={excludeDomains}
                      onChange={(e) => setExcludeDomains(e.target.value)}
                    />
                  </Field>
                  <Field label="Language" hint="Two letters, such as en">
                    <input
                      className="input"
                      maxLength={2}
                      value={language}
                      onChange={(e) => setLanguage(e.target.value.trim().toLowerCase())}
                    />
                  </Field>
                  <Field label="Region" hint="Two letters, such as GB">
                    <input
                      className="input"
                      maxLength={2}
                      value={region}
                      onChange={(e) => setRegion(e.target.value.trim().toUpperCase())}
                    />
                  </Field>
                  <Field label="Published within">
                    <select
                      className="select"
                      value={freshness}
                      onChange={(e) => setFreshness(e.target.value as SearchFreshness | '')}
                    >
                      <option value="">Any time</option>
                      {SEARCH_FRESHNESS.map((f) => (
                        <option key={f} value={f}>
                          The last {f}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Search provider">
                    <select
                      className="select"
                      value={provider}
                      onChange={(e) => setProvider(e.target.value as SearchProvider | '')}
                    >
                      <option value="">First key available</option>
                      {SEARCH_PROVIDERS.map((p) => (
                        <option key={p} value={p}>
                          {humanize(p)}
                        </option>
                      ))}
                    </select>
                  </Field>
                </>
              )}
            </div>
          </details>

          {problem && <div className="small muted">{problem}</div>}
          <div className="row">
            <button type="submit" className="btn primary" disabled={!request || pending}>
              {pending ? <span className="spinner" /> : <Icon name="play" size={14} />}
              {kind === 'fetch' ? 'Fetch' : kind === 'answer' ? 'Answer' : 'Search'}
            </button>
            {pending && (
              <button type="button" className="btn ghost" onClick={() => abort.current?.abort()}>
                Cancel
              </button>
            )}
          </div>
          {request && (
            <details>
              <summary className="small muted" style={{ cursor: 'pointer' }}>
                Request body
              </summary>
              <div style={{ marginTop: 8 }}>
                <Json value={request.body} />
              </div>
            </details>
          )}
        </form>
      </Card>

      <Card title="Response" hint="Shown only on this page. The console does not store queries or page text.">
        <div className="stack" style={{ gap: 14 }}>
          <ErrorState error={error} />
          {result === null && error === undefined && (
            <Empty icon="search" title={pending ? 'Working…' : 'No response yet'}>
              {kind === 'answer' && pending ? 'Searching, reading pages and writing the answer.' : undefined}
            </Empty>
          )}
          {result && (
            <>
              <Tabs
                value={tab}
                onChange={setTab}
                tabs={[
                  { value: 'output', label: 'Output' },
                  { value: 'json', label: 'Raw' },
                ]}
              />
              {tab === 'json' ? (
                <Json value={result.data} />
              ) : result.kind === 'search' ? (
                <SearchOutput data={result.data} />
              ) : result.kind === 'fetch' ? (
                <div className="stack">
                  {result.data.pages.map((p, i) => (
                    <PageOutput key={i} page={p} />
                  ))}
                </div>
              ) : (
                <AnswerOutput data={result.data} />
              )}
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

// A link to a page the API returned. The URL comes from the public web, so only http(s) is linked.
function WebLink({ url, children }: { url: string; children?: ReactNode }) {
  const label = children ?? url;
  if (!/^https?:\/\//i.test(url)) return <span className="web-url">{label}</span>;
  return (
    <a className="web-url" href={url} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
}

function SearchOutput({ data }: { data: WebSearchResponse }) {
  return (
    <>
      <div className="row">
        <Badge tone="accent">{humanize(data.provider)}</Badge>
        <Badge>{data.results.length} result(s)</Badge>
      </div>
      {data.ignoredOptions.length > 0 && (
        <Callout tone="warn">
          {humanize(data.provider)} could not apply: {data.ignoredOptions.join(', ')}.
        </Callout>
      )}
      {data.results.length === 0 && <Empty icon="search" title="No results" />}
      <div className="list">
        {data.results.map((r) => (
          <div key={r.url} className="web-item">
            <WebLink url={r.url}>{r.title || r.url}</WebLink>
            <small className="muted web-url">
              {r.url}
              {r.publishedDate && ` · ${r.publishedDate}`}
            </small>
            <span className="small">{r.snippet}</span>
          </div>
        ))}
      </div>
    </>
  );
}

function PageOutput({ page }: { page: WebPage }) {
  return (
    <div className="web-item">
      <div className="row">
        <Badge tone={page.outcome === 'ok' ? 'good' : 'warn'}>{humanize(page.outcome)}</Badge>
        {page.httpStatus !== null && <Badge>HTTP {page.httpStatus}</Badge>}
        {page.contentType && <Badge>{page.contentType}</Badge>}
        {page.truncated && <Badge tone="warn">text cut</Badge>}
      </div>
      {page.title && <span className="strong">{page.title}</span>}
      <WebLink url={page.finalUrl ?? page.url} />
      {page.text !== null && <pre className="web-text">{page.text === '' ? '(no text)' : page.text}</pre>}
      {page.links.length > 0 && (
        <details>
          <summary className="small muted" style={{ cursor: 'pointer' }}>
            {num(page.links.length)} link(s){page.linksTruncated && ', more on the page'}
          </summary>
          <ul className="web-links small">
            {page.links.map((l, i) => (
              <li key={i}>
                <WebLink url={l.url}>{l.text || l.url}</WebLink>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function AnswerOutput({ data }: { data: WebAnswerResponse }) {
  const [focus, setFocus] = useState<number | null>(null);
  return (
    <>
      {data.model && (
        <div className="row">
          <Badge tone="accent">{data.model}</Badge>
        </div>
      )}
      {data.answer === null ? (
        <Callout>No page could be read, so no model was called.</Callout>
      ) : (
        <>
          <WithCitations
            text={data.answer}
            refs={data.citations.map((c) => c.ref)}
            onCite={(ref) => {
              setFocus(ref);
              document.getElementById(`web-ref-${ref}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }}
          />
          {data.citations.length === 0 && <Callout tone="warn">The answer cites no page, so nothing backs it.</Callout>}
        </>
      )}
      {data.citations.length > 0 && (
        <div className="list">
          {data.citations.map((c) => (
            <div key={c.ref} id={`web-ref-${c.ref}`} className={`web-item ${focus === c.ref ? 'focus' : ''}`}>
              <div>
                [{c.ref}] <WebLink url={c.url}>{c.title ?? c.url}</WebLink>
              </div>
              <blockquote className="web-quote small">{c.quote}</blockquote>
            </div>
          ))}
        </div>
      )}
      {data.sources.length > 0 && (
        <div>
          <div className="small muted">Pages tried</div>
          <ul className="web-links small">
            {data.sources.map((s, i) => (
              <li key={i}>
                <WebLink url={s.url}>{s.title ?? s.url}</WebLink> · {humanize(s.outcome)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
