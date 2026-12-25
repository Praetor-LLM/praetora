import { type FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { endpoints } from '../api/endpoints';
import {
  type AnswerResponse,
  type Citation,
  ID_PATTERN,
  type QueryResponse,
  type RetrievalDocument,
} from '../api/types';
import { Page } from '../layout/Shell';
import { dateTime, num, relative } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useProductPath, useSession } from '../session';
import { Icon } from '../ui/Icon';
import { WithCitations } from '../ui/WithCitations';
import {
  Badge,
  Callout,
  Card,
  Confirm,
  Empty,
  ErrorState,
  Field,
  Loading,
  Modal,
  NeedsScope,
  Segmented,
  StatusBadge,
  Tabs,
  useToast,
} from '../ui/primitives';

const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function Knowledge() {
  const { can, context } = useSession();
  const [tab, setTab] = useState<'documents' | 'search' | 'ask'>('documents');
  if (!can('documents:read')) {
    return (
      <Page title="Knowledge">
        <Card>
          <NeedsScope scopes={['documents:read']} />
        </Card>
      </Page>
    );
  }
  return (
    <Page
      title="Knowledge"
      subtitle={
        <>
          Tenant-isolated retrieval for{' '}
          <strong>
            {[
              context.customerTenantId ?? 'the product',
              context.resourceScope && `${context.resourceScope.type}:${context.resourceScope.id}`,
            ]
              .filter(Boolean)
              .join(' › ')}
          </strong>
          . Documents, chunks and answers never cross this scope.
        </>
      }
    >
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'documents', label: 'Documents' },
          { value: 'search', label: 'Search' },
          { value: 'ask', label: 'Ask with citations' },
        ]}
      />
      {tab === 'documents' && <Documents />}
      {tab === 'search' && <Search />}
      {tab === 'ask' && <Ask />}
    </Page>
  );
}

function Documents() {
  const { api, can } = useSession();
  const path = useProductPath();
  const toast = useToast();
  const docs = useLoad(async () => (await endpoints.documents(api)).documents, [api]);
  const [ingesting, setIngesting] = useState(false);
  const [detail, setDetail] = useState<RetrievalDocument | null>(null);
  const [deleting, setDeleting] = useState<RetrievalDocument | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const processing = (docs.data ?? []).some((d) => d.status === 'processing');
  const { reload } = docs;

  // Poll while ingestion jobs are running.
  useEffect(() => {
    if (!processing) return;
    const t = setInterval(reload, 2000);
    return () => clearInterval(t);
  }, [processing, reload]);

  const remove = async () => {
    if (!deleting) return;
    setPending(true);
    setError(undefined);
    try {
      await endpoints.deleteDocument(api, deleting.documentId);
      toast(`Deleted ${deleting.documentId}`);
      setDeleting(null);
      setDetail(null);
      docs.reload();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Card
      flush
      title="Documents"
      hint="Chunk text and vectors are stored; original files are not (ADR 0013)."
      actions={
        can('documents:write') && (
          <button type="button" className="btn primary sm" onClick={() => setIngesting(true)}>
            <Icon name="upload" size={14} /> Ingest document
          </button>
        )
      }
    >
      <ErrorState error={docs.error} onRetry={docs.reload} />
      {docs.loading && !docs.data ? (
        <div style={{ padding: 18 }}>
          <Loading />
        </div>
      ) : (docs.data ?? []).length === 0 ? (
        <Empty icon="book" title="No documents in this scope" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Document</th>
                <th>Version</th>
                <th>Status</th>
                <th className="num">Chunks</th>
                <th className="num">Characters</th>
                <th>Embedding model</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {docs.data!.map((d) => (
                <tr key={d.documentId} className="clickable" onClick={() => setDetail(d)}>
                  <td className="mono">{d.documentId}</td>
                  <td>{d.version}</td>
                  <td>
                    <span className="row" style={{ gap: 6 }}>
                      <StatusBadge status={d.status} />
                      {d.stale && <StatusBadge status="stale" />}
                    </span>
                  </td>
                  <td className="num">{num(d.chunkCount)}</td>
                  <td className="num">{num(d.contentChars)}</td>
                  <td className="mono small">{d.embeddingModel ?? '—'}</td>
                  <td className="nowrap">{relative(d.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {ingesting && (
        <IngestForm
          onClose={() => setIngesting(false)}
          onDone={(skipped) => {
            setIngesting(false);
            toast(skipped ? 'Unchanged: same version and content' : 'Ingestion started');
            docs.reload();
          }}
        />
      )}
      {detail && (
        <Modal
          title={detail.documentId}
          onClose={() => setDetail(null)}
          footer={
            can('documents:write') && (
              <button type="button" className="btn danger" onClick={() => setDeleting(detail)}>
                <Icon name="trash" size={14} /> Delete document
              </button>
            )
          }
        >
          <dl className="kv">
            <dt>Status</dt>
            <dd>
              <StatusBadge status={detail.status} />{' '}
              {detail.stale && <Badge tone="warn">stale: re-ingest for the current model</Badge>}
            </dd>
            <dt>Version</dt>
            <dd>{detail.version}</dd>
            <dt>Chunks</dt>
            <dd>{num(detail.chunkCount)}</dd>
            <dt>Characters</dt>
            <dd>{num(detail.contentChars)}</dd>
            <dt>Content hash</dt>
            <dd className="mono small">{detail.contentHash ?? '—'}</dd>
            <dt>Embedding model</dt>
            <dd className="mono">{detail.embeddingModel ?? '—'}</dd>
            <dt>Chunker</dt>
            <dd>{detail.chunkerVersion ?? '—'}</dd>
            <dt>Error</dt>
            <dd>{detail.errorCode ?? '—'}</dd>
            <dt>Job</dt>
            <dd className="mono">{detail.jobId ? <Link to={path('jobs')}>{detail.jobId}</Link> : '—'}</dd>
            <dt>Updated</dt>
            <dd>{dateTime(detail.updatedAt)}</dd>
          </dl>
        </Modal>
      )}
      {deleting && (
        <Confirm
          title="Delete document?"
          confirmLabel="Delete"
          danger
          pending={pending}
          error={error}
          onClose={() => setDeleting(null)}
          onConfirm={() => void remove()}
        >
          Every chunk and vector of <span className="mono">{deleting.documentId}</span> in this scope is removed. Later
          searches will not return it.
        </Confirm>
      )}
    </Card>
  );
}

function IngestForm({ onClose, onDone }: { onClose: () => void; onDone: (skipped: boolean) => void }) {
  const { api } = useSession();
  const [documentId, setDocumentId] = useState('');
  const [version, setVersion] = useState('1');
  const [kind, setKind] = useState<'text' | 'file'>('text');
  const [text, setText] = useState('');
  const [file, setFile] = useState<{ name: string; mediaType: string; base64: string; size: number } | null>(null);
  const [fileError, setFileError] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);

  const idError =
    documentId !== '' && !ID_PATTERN.test(documentId) ? 'Letters, digits, ".", "_", ":" or "-"' : undefined;
  const versionError =
    version !== '' && !VERSION_PATTERN.test(version) ? 'Letters, digits, ".", "_", ":" or "-"' : undefined;
  const ready =
    documentId !== '' &&
    version !== '' &&
    !idError &&
    !versionError &&
    (kind === 'text' ? text.trim() !== '' : file !== null);

  // The file is read in the browser and sent as base64; the console keeps no copy.
  const pick = (f: File | undefined) => {
    setFile(null);
    setFileError(undefined);
    if (!f) return;
    const mediaType = f.type === '' && f.name.endsWith('.md') ? 'text/markdown' : f.type || 'text/plain';
    if (!['text/plain', 'text/markdown'].includes(mediaType)) {
      setFileError('Only .txt and .md files. Extract text from PDFs and other formats first.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      setFile({ name: f.name, mediaType, base64: result.slice(result.indexOf(',') + 1), size: f.size });
      if (documentId === '')
        setDocumentId(
          f.name
            .replace(/\.[^.]+$/, '')
            .replace(/[^A-Za-z0-9._:-]/g, '-')
            .slice(0, 128),
        );
    };
    reader.onerror = () => setFileError('The file could not be read');
    reader.readAsDataURL(f);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      const res = await endpoints.ingest(api, {
        documentId,
        version,
        content:
          kind === 'text' ? { type: 'text', text } : { type: 'file', mediaType: file!.mediaType, base64: file!.base64 },
      });
      onDone(res.skipped);
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal title="Ingest document" onClose={onClose} wide>
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <div className="form-grid">
          <Field
            label="Document ID"
            error={idError}
            hint="Your stable identifier. Re-ingest with a new version to update."
          >
            <input className="input mono" value={documentId} onChange={(e) => setDocumentId(e.target.value.trim())} />
          </Field>
          <Field
            label="Version"
            error={versionError}
            hint="Same version + same content is skipped; different content conflicts."
          >
            <input className="input mono" value={version} onChange={(e) => setVersion(e.target.value.trim())} />
          </Field>
        </div>
        <Segmented
          label="Content"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'text', label: 'Paste text' },
            { value: 'file', label: 'Upload .txt / .md' },
          ]}
        />
        {kind === 'text' ? (
          <Field label="Text" hint={`${num(text.length)} characters`}>
            <textarea className="textarea" rows={10} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        ) : (
          <Field
            label="File"
            error={fileError}
            hint={file ? `${file.name} · ${num(file.size)} bytes · ${file.mediaType}` : undefined}
          >
            <input
              className="input"
              type="file"
              accept=".txt,.md,text/plain,text/markdown"
              onChange={(e) => pick(e.target.files?.[0])}
              style={{ paddingTop: 8 }}
            />
          </Field>
        )}
        <ErrorState error={error} />
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!ready || pending}>
            {pending && <span className="spinner" />}
            Ingest
          </button>
        </div>
      </form>
    </Modal>
  );
}

function useDocIds() {
  const { api } = useSession();
  return useLoad(
    async () => (await endpoints.documents(api)).documents.filter((d) => d.status === 'ready').map((d) => d.documentId),
    [api],
  );
}

function DocFilter({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const ids = useDocIds();
  if (!ids.data || ids.data.length === 0) return null;
  return (
    <Field label="Limit to documents" hint="None selected searches every ready document in scope." group>
      <div className="chips">
        {ids.data.map((id) => {
          const on = value.includes(id);
          return (
            <button
              key={id}
              type="button"
              className="chip mono"
              aria-pressed={on}
              onClick={() => onChange(on ? value.filter((x) => x !== id) : [...value, id])}
            >
              {id}
            </button>
          );
        })}
      </div>
    </Field>
  );
}

function Chunk({ c, highlighted = false }: { c: Citation; highlighted?: boolean }) {
  return (
    <div
      id={`ref-${c.ref}`}
      className="list-item"
      style={{ alignItems: 'flex-start', ...(highlighted ? { borderColor: 'var(--accent)' } : {}) }}
    >
      <span className="li-icon strong">{c.ref}</span>
      <span className="li-text">
        <span className="row between small">
          <span className="mono">
            {c.documentId} · v{c.version} · chunk {c.chunkIndex} · {c.startOffset}–{c.endOffset}
          </span>
          <span className="strong">{c.score.toFixed(3)}</span>
        </span>
        <span className="output-text" style={{ display: 'block', marginTop: 6 }}>
          {c.text}
        </span>
      </span>
    </div>
  );
}

function Search() {
  const { api } = useSession();
  const [query, setQuery] = useState('');
  const [topK, setTopK] = useState(5);
  const [docIds, setDocIds] = useState<string[]>([]);
  const [result, setResult] = useState<QueryResponse | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const run = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      setResult(await endpoints.query(api, { query, topK, ...(docIds.length > 0 && { documentIds: docIds }) }));
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="grid g-1-2">
      <Card title="Semantic search" hint="POST /v1/retrieval/query">
        <form className="stack" onSubmit={(e) => void run(e)}>
          <Field label="Query">
            <textarea
              className="textarea"
              rows={3}
              value={query}
              maxLength={8000}
              onChange={(e) => setQuery(e.target.value)}
            />
          </Field>
          <Field label={`Top K: ${topK}`}>
            <input type="range" min={1} max={20} value={topK} onChange={(e) => setTopK(Number(e.target.value))} />
          </Field>
          <DocFilter value={docIds} onChange={setDocIds} />
          <button type="submit" className="btn primary" disabled={query.trim() === '' || pending}>
            {pending ? <span className="spinner" /> : <Icon name="search" size={14} />}
            Search
          </button>
        </form>
      </Card>
      <Card title="Results" hint={result ? `Embedding model ${result.embeddingModel}` : undefined}>
        <ErrorState error={error} />
        {result === null ? (
          <Empty icon="search" title="Run a search" />
        ) : result.chunks.length === 0 ? (
          <Empty icon="search" title="No matching chunks in this scope" />
        ) : (
          <div className="list">
            {result.chunks.map((c) => (
              <Chunk key={c.ref} c={c} />
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function Ask() {
  const { api, can } = useSession();
  const models = useLoad(
    async () =>
      can('models:read') ? (await endpoints.models(api)).models.filter((m) => m.capabilities.includes('chat')) : [],
    [api],
  );
  const [question, setQuestion] = useState('');
  const [topK, setTopK] = useState(5);
  const [model, setModel] = useState('');
  const [docIds, setDocIds] = useState<string[]>([]);
  const [result, setResult] = useState<AnswerResponse | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);

  if (!can('ai:invoke')) {
    return (
      <Card>
        <NeedsScope scopes={['documents:read', 'ai:invoke']} />
      </Card>
    );
  }

  const run = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    setFocus(null);
    try {
      setResult(
        await endpoints.answer(api, {
          question,
          topK,
          ...(model !== '' && { model }),
          ...(docIds.length > 0 && { documentIds: docIds }),
        }),
      );
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="grid g-1-2">
      <Card
        title="Ask"
        hint="POST /v1/retrieval/answer: retrieval + text.generate, citations limited to authorized sources."
      >
        <form className="stack" onSubmit={(e) => void run(e)}>
          <Field label="Question">
            <textarea
              className="textarea"
              rows={3}
              value={question}
              maxLength={8000}
              onChange={(e) => setQuestion(e.target.value)}
            />
          </Field>
          <div className="form-grid">
            <Field label={`Top K: ${topK}`}>
              <input type="range" min={1} max={20} value={topK} onChange={(e) => setTopK(Number(e.target.value))} />
            </Field>
            <Field label="Model">
              <select className="select" value={model} onChange={(e) => setModel(e.target.value)}>
                <option value="">Policy default</option>
                {(models.data ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <DocFilter value={docIds} onChange={setDocIds} />
          <button type="submit" className="btn primary" disabled={question.trim() === '' || pending}>
            {pending ? <span className="spinner" /> : <Icon name="send" size={14} />}
            Ask
          </button>
        </form>
      </Card>
      <Card title="Answer" hint={result?.model ? `Answered by ${result.model}` : undefined}>
        <ErrorState error={error} />
        {result === null ? (
          <Empty icon="sparkles" title="Ask a question about this scope's documents" />
        ) : result.answer === null ? (
          <Callout>No relevant sources in this scope, so no model was called.</Callout>
        ) : (
          <div className="stack">
            <WithCitations
              text={result.answer}
              refs={result.citations.map((c) => c.ref)}
              onCite={(ref) => {
                setFocus(ref);
                document.getElementById(`ref-${ref}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              }}
            />
            <div className="small muted">
              Sources ({result.usedRefs.length} cited of {result.citations.length} retrieved)
            </div>
            <div className="list">
              {result.citations.map((c) => (
                <Chunk
                  key={c.ref}
                  c={c}
                  highlighted={focus === c.ref || (focus === null && result.usedRefs.includes(c.ref))}
                />
              ))}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
