import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { endpoints } from '../api/endpoints';
import { ApiError } from '../api/client';
import {
  type AIRequest,
  type AIResponse,
  type ContentPart,
  DEFAULT_REDACTION_ENTITIES,
  DOCUMENT_MEDIA_TYPES,
  ID_PATTERN,
  IMAGE_MEDIA_TYPES,
  MAX_BINARY_PARTS,
  type PromptVersion,
  REASONING_EFFORTS,
  type ReasoningEffort,
  REDACTION_DOCUMENT_MODES,
  type RedactionDocumentMode,
  type RedactionLanguage,
  type RedactionRequest,
  type RequestMessage,
  type StreamEvent,
} from '../api/types';
import { Page } from '../layout/Shell';
import { bytes, duration, humanize, num } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useSession } from '../session';
import { Icon } from '../ui/Icon';
import {
  Badge,
  Callout,
  Card,
  ChipSelect,
  CodeBlock,
  Empty,
  ErrorState,
  Field,
  Json,
  NeedsScope,
  Segmented,
  StatusBadge,
  Tabs,
} from '../ui/primitives';
import { WebPlayground } from './WebPlayground';

type Source = 'messages' | 'prompt';
type RedactionChoice = 'policy' | 'on' | 'off';

// A file attached to a message: read in the browser and sent inline as base64 (ADR 0026). The
// console keeps it only in this page's state and never stores or logs it.
interface Attachment {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly part: Extract<ContentPart, { type: 'image' | 'document' }>;
}

interface DraftMessage {
  readonly role: RequestMessage['role'];
  readonly content: string;
  readonly files: readonly Attachment[];
}

const ACCEPT = [...IMAGE_MEDIA_TYPES, ...DOCUMENT_MEDIA_TYPES].join(',');

function toParts(m: DraftMessage): RequestMessage['content'] {
  if (m.files.length === 0) return m.content;
  return [
    ...(m.content.trim() !== '' ? [{ type: 'text' as const, text: m.content }] : []),
    ...m.files.map((f) => f.part),
  ];
}

function readFile(file: File, id: number): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const image = (IMAGE_MEDIA_TYPES as readonly string[]).includes(file.type);
    if (!image && file.type !== 'application/pdf') {
      reject(new Error(`${file.name}: only PNG, JPEG, WebP, GIF images and PDF documents can be attached`));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`${file.name} could not be read`));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const data = result.slice(result.indexOf(',') + 1);
      const part = image
        ? { type: 'image' as const, mediaType: file.type as (typeof IMAGE_MEDIA_TYPES)[number], data }
        : { type: 'document' as const, mediaType: 'application/pdf' as const, data };
      resolve({ id, name: file.name, size: file.size, part });
    };
    reader.readAsDataURL(file);
  });
}

// The request body with file data shortened, for display.
function withoutFileData(body: AIRequest): AIRequest {
  const input = body.input as { messages?: RequestMessage[] } | undefined;
  if (!input?.messages) return body;
  return {
    ...body,
    input: {
      ...input,
      messages: input.messages.map((m) =>
        typeof m.content === 'string'
          ? m
          : {
              ...m,
              content: m.content.map((p) =>
                p.type === 'text' ? p : { ...p, data: `[${num(p.data.length)} base64 characters]` },
              ),
            },
      ),
    },
  };
}

function newKey(): string {
  return `console-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function parseMetadata(text: string): { value?: Record<string, string>; error?: string } {
  const out: Record<string, string> = {};
  for (const line of text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    const i = line.indexOf('=');
    if (i <= 0) return { error: 'Use key=value, one per line' };
    const k = line.slice(0, i).trim();
    if (!/^[a-z][a-z0-9_.]{0,63}$/.test(k)) return { error: `Invalid metadata key: ${k}` };
    out[k] = line
      .slice(i + 1)
      .trim()
      .slice(0, 128);
  }
  if (Object.keys(out).length > 16) return { error: 'At most 16 metadata keys' };
  return Object.keys(out).length === 0 ? {} : { value: out };
}

export function Playground() {
  const { api, can } = useSession();
  const [params] = useSearchParams();
  const capabilities = useLoad(async () => (await endpoints.capabilities(api)).capabilities, [api]);
  const models = useLoad(async () => (can('models:read') ? (await endpoints.models(api)).models : null), [api]);
  // The effective data protection settings, to explain what the options below will do.
  const policy = useLoad(async () => (can('models:read') ? await endpoints.modelPolicy(api) : null), [api]);
  const prompts = useLoad(
    async () =>
      can('prompts:read') ? (await endpoints.prompts(api)).prompts.filter((p) => p.status === 'active') : [],
    [api],
  );

  const [capability, setCapability] = useState('text.generate');
  const [model, setModel] = useState('');
  const [source, setSource] = useState<Source>(params.get('prompt') ? 'prompt' : 'messages');
  const [messages, setMessages] = useState<DraftMessage[]>([
    { role: 'system', content: 'You are a concise assistant.', files: [] },
    { role: 'user', content: 'Summarize what a multi-tenant AI platform does in two sentences.', files: [] },
  ]);
  const [fileError, setFileError] = useState<string | undefined>(undefined);
  const nextFileId = useRef(1);
  const [reasoning, setReasoning] = useState<ReasoningEffort | ''>('');
  const [personal, setPersonal] = useState(false);
  const [redaction, setRedaction] = useState<RedactionChoice>('policy');
  const [redactEntities, setRedactEntities] = useState<string[]>([]);
  const [redactLanguage, setRedactLanguage] = useState<RedactionLanguage | ''>('');
  const [redactDocumentMode, setRedactDocumentMode] = useState<RedactionDocumentMode | ''>('');
  const [restore, setRestore] = useState(false);
  const [stream, setStream] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [promptKey, setPromptKey] = useState(
    params.get('prompt') ? `${params.get('prompt')}@${params.get('version') ?? ''}` : '',
  );
  const [variables, setVariables] = useState<Record<string, string>>({});
  const [texts, setTexts] = useState('Refunds are processed within 14 days.\nSupport hours are 8am to 6pm CET.');
  const [temperature, setTemperature] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [timeoutMs, setTimeoutMs] = useState('');
  const [structured, setStructured] = useState(false);
  const [schemaName, setSchemaName] = useState('answer');
  const [schemaText, setSchemaText] = useState(
    JSON.stringify(
      {
        type: 'object',
        properties: { summary: { type: 'string' }, confidence: { type: 'number' } },
        required: ['summary', 'confidence'],
        additionalProperties: false,
      },
      null,
      2,
    ),
  );
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [metadataText, setMetadataText] = useState('');
  const [response, setResponse] = useState<AIResponse | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const [tab, setTab] = useState<'output' | 'usage' | 'json'>('output');
  const abort = useRef<AbortController | null>(null);

  const cap = capabilities.data?.find((c) => c.id === capability);
  const isEmbed = cap?.operation === 'embedding';
  const modelOptions = (models.data ?? []).filter(
    (m) =>
      m.capabilities.includes(isEmbed ? 'embeddings' : 'chat') &&
      (!structured || m.capabilities.includes('structured_output')),
  );
  const selectedModel = models.data?.find((m) => m.id === model);
  const fileCount = source === 'messages' ? messages.reduce((n, m) => n + m.files.length, 0) : 0;
  const fileBytes = messages.reduce((n, m) => n + m.files.reduce((k, f) => k + f.part.data.length, 0), 0);
  const protection = policy.data?.effective;
  const redactionPolicy = protection?.redaction;
  const entityChoices = [
    ...(redactionPolicy?.entities ?? DEFAULT_REDACTION_ENTITIES),
    ...(redactionPolicy?.customPatterns ?? []).map((c) => `CUSTOM_${c.name}`),
  ];
  const canStream = !isEmbed && !structured && fileCount === 0;
  const selectedPrompt: PromptVersion | undefined = prompts.data?.find((p) => `${p.name}@${p.version}` === promptKey);

  const metadata = parseMetadata(metadataText);
  let schema: Record<string, unknown> | undefined;
  let schemaError: string | undefined;
  if (structured && !isEmbed) {
    try {
      const parsed: unknown = JSON.parse(schemaText);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) schemaError = 'Must be a JSON object';
      else schema = parsed as Record<string, unknown>;
    } catch {
      schemaError = 'Invalid JSON';
    }
  }

  const request = useMemo((): { body?: AIRequest; problem?: string } => {
    if (!cap) return { problem: 'Choose a capability' };
    const settings: Record<string, unknown> = {};
    if (!isEmbed) {
      if (temperature !== '') settings['temperature'] = Number(temperature);
      if (maxTokens !== '') settings['maxOutputTokens'] = Number(maxTokens);
      if (reasoning !== '') settings['reasoning'] = { effort: reasoning };
    }
    let input: unknown;
    let prompt: AIRequest['prompt'];
    if (isEmbed) {
      const list = texts
        .split('\n')
        .map((t) => t.trim())
        .filter(Boolean);
      if (list.length === 0) return { problem: 'Add at least one text' };
      input = { texts: list };
    } else if (source === 'prompt') {
      if (!selectedPrompt) return { problem: 'Choose an active prompt version' };
      prompt = {
        name: selectedPrompt.name,
        version: selectedPrompt.version,
        // Only the selected version's variables, so values typed for another prompt never leak in.
        variables: Object.fromEntries(
          selectedPrompt.variables
            .map((v): [string, string] => [v.name, variables[v.name] ?? ''])
            .filter(([, v]) => v !== ''),
        ),
      };
      input = Object.keys(settings).length > 0 ? settings : undefined;
    } else {
      const list = messages.filter((m) => m.content.trim() !== '' || m.files.length > 0);
      if (list.length === 0) return { problem: 'Add a message' };
      if (fileCount > MAX_BINARY_PARTS) return { problem: `Attach at most ${MAX_BINARY_PARTS} files per request` };
      input = { messages: list.map((m) => ({ role: m.role, content: toParts(m) })), ...settings };
    }
    let redactionRequest: RedactionRequest | undefined;
    if (!isEmbed && redaction === 'off') redactionRequest = { enabled: false, restore: false };
    if (!isEmbed && redaction === 'on') {
      redactionRequest = {
        enabled: true,
        ...(redactEntities.length > 0 && { entities: redactEntities }),
        ...(redactLanguage !== '' && { language: redactLanguage }),
        ...(redactDocumentMode !== '' && { documentMode: redactDocumentMode }),
        restore,
      };
    }
    if (schemaError) return { problem: `Output schema: ${schemaError}` };
    if (metadata.error) return { problem: metadata.error };
    if (idempotencyKey !== '' && !ID_PATTERN.test(idempotencyKey)) return { problem: 'Invalid idempotency key' };
    const body: AIRequest = {
      capability: cap.id,
      capabilityVersion: cap.version,
      ...(model !== '' && { model }),
      ...(input !== undefined && { input }),
      ...(prompt && { prompt }),
      ...(schema && { responseFormat: { type: 'json_schema' as const, name: schemaName, schema } }),
      ...(personal && { dataClass: 'personal' as const }),
      ...(redactionRequest && { redaction: redactionRequest }),
      ...(timeoutMs !== '' && { timeoutMs: Number(timeoutMs) }),
      ...(idempotencyKey !== '' && { idempotencyKey }),
      ...(metadata.value && { metadata: metadata.value }),
    };
    return { body };
  }, [
    cap,
    isEmbed,
    temperature,
    maxTokens,
    texts,
    source,
    selectedPrompt,
    variables,
    messages,
    schemaError,
    metadata.error,
    metadata.value,
    idempotencyKey,
    model,
    schema,
    schemaName,
    timeoutMs,
    reasoning,
    fileCount,
    personal,
    redaction,
    redactEntities,
    redactLanguage,
    redactDocumentMode,
    restore,
  ]);

  const attach = async (index: number, list: FileList | null) => {
    if (!list) return;
    setFileError(undefined);
    try {
      const files = await Promise.all([...list].map((f) => readFile(f, nextFileId.current++)));
      setMessages((all) => all.map((x, j) => (j === index ? { ...x, files: [...x.files, ...files] } : x)));
    } catch (err: unknown) {
      setFileError(err instanceof Error ? err.message : 'The file could not be read');
    }
  };

  const run = async () => {
    if (!request.body) return;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setPending(true);
    setError(undefined);
    try {
      if (stream && canStream) {
        setResponse(null);
        setStreaming(true);
        setTab('output');
        await endpoints.stream(
          api,
          request.body,
          (e) => setResponse((r) => applyEvent(r, e, setError)),
          controller.signal,
        );
      } else {
        const res = await endpoints.invoke(api, request.body, controller.signal);
        setResponse(res);
        setTab('output');
      }
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) setError(err);
    } finally {
      setPending(false);
      setStreaming(false);
    }
  };

  if (!can('ai:invoke')) {
    return (
      <Page title="AI Playground">
        <Card>
          <NeedsScope scopes={['ai:invoke']} />
        </Card>
      </Page>
    );
  }

  const picker = (
    <div className="picker">
      <Segmented
        label="Capability"
        value={capability}
        onChange={(v) => {
          abort.current?.abort();
          setCapability(v);
          setModel('');
        }}
        options={(capabilities.data ?? []).map((c) => ({ value: c.id, label: c.id }))}
      />
    </div>
  );
  const subtitle =
    'Runs the same capabilities your products call, in the current tenant context. Requests count toward usage and quotas like any other.';

  // Web capabilities have their own endpoint, input and output (ADR 0032).
  if (cap?.endpoint !== undefined) {
    return (
      <Page title="AI Playground" subtitle={subtitle}>
        {picker}
        <WebPlayground
          key={cap.id}
          capability={cap}
          models={models.data ?? null}
          searchAvailable={capabilities.data?.some((c) => c.id === 'web.search') ?? false}
          redactionRequired={redactionPolicy?.mode === 'required'}
        />
      </Page>
    );
  }

  return (
    <Page title="AI Playground" subtitle={subtitle}>
      {picker}
      <div className="grid g-2">
        <Card title="Request">
          <div className="stack" style={{ gap: 14 }}>
            <ErrorState error={capabilities.error} />
            {cap && (
              <div className="row small muted">
                <StatusBadge status={cap.status} />v{cap.version} · {cap.description}
              </div>
            )}

            <Field label="Model" hint="Leave on default to let the model policy choose (with its fallbacks).">
              {models.data === null ? (
                <input
                  className="input"
                  value={model}
                  onChange={(e) => setModel(e.target.value.trim())}
                  placeholder="provider/model (optional)"
                />
              ) : (
                <select className="select" value={model} onChange={(e) => setModel(e.target.value)}>
                  <option value="">Policy default</option>
                  {modelOptions.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                      {m.defaultFor.length > 0 ? ' (default)' : ''}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {selectedModel && !isEmbed && (
              <div className="chips small" aria-label="Model support">
                {selectedModel.capabilities.includes('image_input') && <Badge>images</Badge>}
                {selectedModel.capabilities.includes('document_input') && <Badge>PDF</Badge>}
                {selectedModel.reasoningEfforts.length > 0 && <Badge>reasoning</Badge>}
                {selectedModel.unsupportedParameters.map((p) => (
                  <Badge key={p} tone="warn">
                    no {p}
                  </Badge>
                ))}
              </div>
            )}

            {isEmbed ? (
              <Field label="Texts" hint="One text per line, up to 256.">
                <textarea className="textarea" rows={6} value={texts} onChange={(e) => setTexts(e.target.value)} />
              </Field>
            ) : (
              <>
                <Segmented
                  label="Input source"
                  value={source}
                  onChange={setSource}
                  options={[
                    { value: 'messages', label: 'Messages' },
                    { value: 'prompt', label: 'Stored prompt' },
                  ]}
                />
                {source === 'messages' ? (
                  <div className="stack" style={{ gap: 10 }}>
                    {messages.map((m, i) => (
                      <div key={i} className="stack" style={{ gap: 6 }}>
                        <div className="row between">
                          <select
                            className="select"
                            style={{ width: 140, height: 32 }}
                            value={m.role}
                            aria-label={`Message ${i + 1} role`}
                            onChange={(e) =>
                              setMessages((list) =>
                                list.map((x, j) =>
                                  j === i ? { ...x, role: e.target.value as DraftMessage['role'] } : x,
                                ),
                              )
                            }
                          >
                            <option value="system">system</option>
                            <option value="user">user</option>
                            <option value="assistant">assistant</option>
                          </select>
                          <button
                            type="button"
                            className="icon-btn plain"
                            aria-label={`Remove message ${i + 1}`}
                            onClick={() => setMessages((list) => list.filter((_, j) => j !== i))}
                          >
                            <Icon name="trash" size={15} />
                          </button>
                        </div>
                        <textarea
                          className="textarea"
                          rows={3}
                          aria-label={`Message ${i + 1} content`}
                          value={m.content}
                          onChange={(e) =>
                            setMessages((list) => list.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)))
                          }
                        />
                        <div className="row" style={{ gap: 6 }}>
                          {m.files.map((f) => (
                            <span key={f.id} className="chip small">
                              <Icon name={f.part.type === 'image' ? 'file' : 'book'} size={13} />
                              {f.name} · {bytes(f.size)}
                              <button
                                type="button"
                                className="icon-btn plain"
                                aria-label={`Remove ${f.name}`}
                                onClick={() =>
                                  setMessages((list) =>
                                    list.map((x, j) =>
                                      j === i ? { ...x, files: x.files.filter((y) => y.id !== f.id) } : x,
                                    ),
                                  )
                                }
                              >
                                <Icon name="x" size={12} />
                              </button>
                            </span>
                          ))}
                          {m.role === 'user' && (
                            <label className="btn sm ghost" style={{ cursor: 'pointer' }}>
                              <Icon name="upload" size={13} /> Attach image or PDF
                              <input
                                type="file"
                                accept={ACCEPT}
                                multiple
                                hidden
                                aria-label={`Attach files to message ${i + 1}`}
                                onChange={(e) => {
                                  void attach(i, e.target.files);
                                  e.target.value = '';
                                }}
                              />
                            </label>
                          )}
                        </div>
                      </div>
                    ))}
                    {fileError && <small className="err">{fileError}</small>}
                    {fileCount > 0 && (
                      <small className="muted">
                        {fileCount} of {MAX_BINARY_PARTS} files, about {bytes(fileBytes)} as base64. The API refuses
                        requests over its body limit (HTTP_BODY_LIMIT, 1 MB by default). Files are not stored.
                      </small>
                    )}
                    <button
                      type="button"
                      className="btn sm"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={() => setMessages((list) => [...list, { role: 'user', content: '', files: [] }])}
                    >
                      <Icon name="plus" size={14} /> Add message
                    </button>
                  </div>
                ) : prompts.data && prompts.data.length === 0 ? (
                  <Callout>No active prompt versions at this level. Create one under Prompts.</Callout>
                ) : (
                  <div className="stack" style={{ gap: 10 }}>
                    <Field label="Prompt version" hint="Only active versions can be invoked; the version is pinned.">
                      <select className="select" value={promptKey} onChange={(e) => setPromptKey(e.target.value)}>
                        <option value="">Choose…</option>
                        {(prompts.data ?? []).map((p) => (
                          <option key={`${p.name}@${p.version}`} value={`${p.name}@${p.version}`}>
                            {p.name} · v{p.version}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {selectedPrompt?.variables.map((v) => (
                      <Field
                        key={v.name}
                        label={
                          <>
                            <span className="mono">{v.name}</span>
                            {v.required ? ' *' : ''}
                          </>
                        }
                        hint={v.description ?? `Up to ${num(v.maxLength)} characters`}
                      >
                        <textarea
                          className="textarea"
                          rows={2}
                          maxLength={v.maxLength}
                          value={variables[v.name] ?? ''}
                          onChange={(e) => setVariables((x) => ({ ...x, [v.name]: e.target.value }))}
                        />
                      </Field>
                    ))}
                  </div>
                )}
              </>
            )}

            {!isEmbed && (
              <details open={personal || redaction !== 'policy'}>
                <summary className="strong" style={{ cursor: 'pointer' }}>
                  Data protection
                </summary>
                <div className="stack" style={{ gap: 14, marginTop: 12 }}>
                  <Field
                    label="Personal data"
                    hint={
                      protection && !protection.personalDataMode
                        ? 'Personal data mode is off for this product: such requests are refused (Models › Data protection).'
                        : 'Runs only on a provider credential with a zero data retention attestation.'
                    }
                    group
                  >
                    <label className="check">
                      <input type="checkbox" checked={personal} onChange={(e) => setPersonal(e.target.checked)} />
                      This request contains personal data
                    </label>
                  </Field>
                  <Field
                    label="PII redaction"
                    hint={
                      redactionPolicy
                        ? `Product policy: ${redactionPolicy.mode}${redactionPolicy.mode === 'off' ? ' (requests cannot turn it on)' : redactionPolicy.mode === 'required' ? ' (always on; cannot be narrowed or turned off)' : ''}.`
                        : 'Follows the product redaction policy unless set here.'
                    }
                    group
                  >
                    <Segmented
                      label="PII redaction"
                      value={redaction}
                      onChange={setRedaction}
                      options={[
                        { value: 'policy', label: 'Follow policy' },
                        { value: 'on', label: 'Redact' },
                        { value: 'off', label: 'Do not redact' },
                      ]}
                    />
                  </Field>
                  {redaction === 'on' && (
                    <>
                      <Field
                        label="Entity types"
                        hint="None chosen: every type the policy enables. Choosing narrows it."
                        group
                      >
                        <ChipSelect
                          label="Entity types to redact"
                          options={entityChoices}
                          value={redactEntities}
                          onChange={setRedactEntities}
                        />
                      </Field>
                      <div className="form-grid">
                        <Field label="Language">
                          <select
                            className="select"
                            value={redactLanguage}
                            onChange={(e) => setRedactLanguage(e.target.value as RedactionLanguage | '')}
                          >
                            <option value="">
                              Policy default{redactionPolicy ? ` (${redactionPolicy.language})` : ''}
                            </option>
                            <option value="en">English</option>
                            <option value="de">German</option>
                          </select>
                        </Field>
                        <Field label="Images and PDFs" hint="text: OCR text only · image: blacked-out pages">
                          <select
                            className="select"
                            value={redactDocumentMode}
                            onChange={(e) => setRedactDocumentMode(e.target.value as RedactionDocumentMode | '')}
                          >
                            <option value="">
                              Policy default{redactionPolicy ? ` (${redactionPolicy.documentModes[0]})` : ''}
                            </option>
                            {(redactionPolicy?.documentModes ?? REDACTION_DOCUMENT_MODES).map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        </Field>
                      </div>
                      <label className="check">
                        <input type="checkbox" checked={restore} onChange={(e) => setRestore(e.target.checked)} />
                        Put the original values back into the model's answer
                      </label>
                    </>
                  )}
                </div>
              </details>
            )}

            <details>
              <summary className="strong" style={{ cursor: 'pointer' }}>
                Settings
              </summary>
              <div className="stack" style={{ gap: 14, marginTop: 12 }}>
                <div className="form-grid">
                  {!isEmbed && (
                    <>
                      <Field label="Temperature" hint="0 – 2">
                        <input
                          className="input"
                          type="number"
                          min={0}
                          max={2}
                          step={0.1}
                          value={temperature}
                          onChange={(e) => setTemperature(e.target.value)}
                        />
                      </Field>
                      <Field
                        label="Reasoning effort"
                        hint={
                          selectedModel && selectedModel.reasoningEfforts.length === 0
                            ? 'This model takes no reasoning option.'
                            : 'Thinking tokens count toward max output tokens.'
                        }
                      >
                        <select
                          className="select"
                          value={reasoning}
                          onChange={(e) => setReasoning(e.target.value as ReasoningEffort | '')}
                        >
                          <option value="">Provider default</option>
                          {(selectedModel ? selectedModel.reasoningEfforts : REASONING_EFFORTS).map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Max output tokens">
                        <input
                          className="input"
                          type="number"
                          min={1}
                          max={64000}
                          value={maxTokens}
                          onChange={(e) => setMaxTokens(e.target.value)}
                        />
                      </Field>
                    </>
                  )}
                  <Field label="Timeout (ms)" hint="1,000 – 300,000">
                    <input
                      className="input"
                      type="number"
                      min={1000}
                      max={300000}
                      step={1000}
                      value={timeoutMs}
                      onChange={(e) => setTimeoutMs(e.target.value)}
                    />
                  </Field>
                </div>
                <Field label="Idempotency key" hint="Retries with the same key are rejected as duplicates.">
                  <div className="row" style={{ flexWrap: 'nowrap' }}>
                    <input
                      className="input mono"
                      value={idempotencyKey}
                      onChange={(e) => setIdempotencyKey(e.target.value.trim())}
                      aria-invalid={idempotencyKey !== '' && !ID_PATTERN.test(idempotencyKey)}
                    />
                    <button type="button" className="btn sm" onClick={() => setIdempotencyKey(newKey())}>
                      Generate
                    </button>
                  </div>
                </Field>
                <Field
                  label="Metadata"
                  hint="key=value per line, for your own reporting. Never sent to the provider."
                  error={metadata.error}
                >
                  <textarea
                    className="textarea code"
                    rows={2}
                    value={metadataText}
                    onChange={(e) => setMetadataText(e.target.value)}
                    placeholder="feature=summaries"
                  />
                </Field>
                {!isEmbed && cap?.supportsStructuredOutput && (
                  <div className="stack" style={{ gap: 10 }}>
                    <label className="check">
                      <input type="checkbox" checked={structured} onChange={(e) => setStructured(e.target.checked)} />
                      Structured output (JSON schema, validated by the platform)
                    </label>
                    {structured && (
                      <>
                        <Field label="Schema name">
                          <input className="input" value={schemaName} onChange={(e) => setSchemaName(e.target.value)} />
                        </Field>
                        <Field label="JSON schema" error={schemaError}>
                          <textarea
                            className="textarea code"
                            rows={8}
                            value={schemaText}
                            onChange={(e) => setSchemaText(e.target.value)}
                            aria-invalid={schemaError !== undefined}
                          />
                        </Field>
                      </>
                    )}
                  </div>
                )}
              </div>
            </details>

            {request.problem && <div className="small muted">{request.problem}</div>}
            {!isEmbed && (
              <label className="check">
                <input
                  type="checkbox"
                  checked={stream && canStream}
                  disabled={!canStream}
                  onChange={(e) => setStream(e.target.checked)}
                />
                Stream the response
                {!canStream && <span className="muted small"> (not with files or structured output)</span>}
              </label>
            )}
            <div className="row">
              <button
                type="button"
                className="btn primary"
                disabled={!request.body || pending}
                onClick={() => void run()}
              >
                {pending ? <span className="spinner" /> : <Icon name="play" size={14} />}
                {stream && canStream ? 'Stream' : 'Invoke'}
              </button>
              {pending && (
                <button type="button" className="btn ghost" onClick={() => abort.current?.abort()}>
                  Cancel
                </button>
              )}
            </div>
            {request.body && (
              <details>
                <summary className="small muted" style={{ cursor: 'pointer' }}>
                  Request body
                </summary>
                <div style={{ marginTop: 8 }}>
                  <Json value={withoutFileData(request.body)} />
                </div>
              </details>
            )}
          </div>
        </Card>

        <Card title="Response" hint="Shown only on this page. The console does not store prompts or output.">
          <div className="stack" style={{ gap: 14 }}>
            <ErrorState error={error} />
            {response === null && error === undefined && (
              <Empty icon="sparkles" title="No response yet">
                Build a request and press Invoke.
              </Empty>
            )}
            {response && (
              <>
                <div className="row">
                  <Badge tone="accent">{response.model.id}</Badge>
                  {response.prompt && (
                    <Badge>
                      {response.prompt.name} v{response.prompt.version}
                    </Badge>
                  )}
                  {streaming ? (
                    <Badge tone="accent">streaming…</Badge>
                  ) : (
                    <>
                      <Badge>{response.attempts.length} attempt(s)</Badge>
                      <Badge>{num(response.usage.totalTokens)} tokens</Badge>
                    </>
                  )}
                  {response.redaction && <Badge tone="good">PII redacted</Badge>}
                </div>
                {response.truncated && (
                  <Callout tone="warn">
                    The output hit the max output tokens cap and is incomplete. Raise max output tokens
                    {response.usage.reasoningTokens ? ' (reasoning tokens count toward it)' : ''}.
                  </Callout>
                )}
                {response.redaction && <RedactionResult summary={response.redaction} />}
                <Tabs
                  value={tab}
                  onChange={setTab}
                  tabs={[
                    { value: 'output', label: 'Output' },
                    { value: 'usage', label: 'Usage & attempts' },
                    { value: 'json', label: 'Raw' },
                  ]}
                />
                {tab === 'output' &&
                  (response.output.type === 'text' ? (
                    <div className="output-text">{response.output.text}</div>
                  ) : response.output.type === 'json' ? (
                    <Json value={response.output.value} />
                  ) : (
                    <div className="stack" style={{ gap: 8 }}>
                      <div className="text-2">
                        {response.output.vectors.length} vector(s) × {response.output.dimensions} dimensions
                      </div>
                      {response.output.vectors.map((v, i) => (
                        <CodeBlock key={i} copy={false}>
                          {`[${v
                            .slice(0, 8)
                            .map((x) => x.toFixed(4))
                            .join(', ')}, … ${v.length - 8} more]`}
                        </CodeBlock>
                      ))}
                    </div>
                  ))}
                {tab === 'usage' && (
                  <div className="stack">
                    <dl className="kv">
                      <dt>Request ID</dt>
                      <dd className="mono">{response.requestId}</dd>
                      <dt>Correlation ID</dt>
                      <dd className="mono">{response.correlationId}</dd>
                      <dt>Capability</dt>
                      <dd>
                        {response.capability.id} v{response.capability.version}
                      </dd>
                      <dt>Usage source</dt>
                      <dd>{humanize(response.usage.source)}</dd>
                      <dt>Input / output</dt>
                      <dd>
                        {num(response.usage.inputTokens)} / {num(response.usage.outputTokens)} tokens
                      </dd>
                      {response.usage.reasoningTokens !== undefined && (
                        <>
                          <dt>Reasoning</dt>
                          <dd>{num(response.usage.reasoningTokens)} tokens (part of output)</dd>
                        </>
                      )}
                      {response.usage.cachedInputTokens !== undefined && (
                        <>
                          <dt>Cached input</dt>
                          <dd>{num(response.usage.cachedInputTokens)} tokens</dd>
                        </>
                      )}
                      <dt>Finish reason</dt>
                      <dd>{response.finishReason ?? (streaming ? '…' : 'not reported')}</dd>
                    </dl>
                    <div className="table-wrap">
                      <table className="table">
                        <thead>
                          <tr>
                            <th>#</th>
                            <th>Model</th>
                            <th>Outcome</th>
                            <th className="num">Duration</th>
                            <th className="num">Tokens</th>
                          </tr>
                        </thead>
                        <tbody>
                          {response.attempts.map((a) => (
                            <tr key={a.attemptNumber}>
                              <td>{a.attemptNumber}</td>
                              <td className="mono">{a.modelId}</td>
                              <td>
                                <StatusBadge status={a.outcome} />
                              </td>
                              <td className="num">{duration(a.durationMs)}</td>
                              <td className="num">{num(a.usage.totalTokens)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
                {tab === 'json' && (
                  <Json
                    value={
                      response.output.type === 'embeddings'
                        ? {
                            ...response,
                            output: {
                              ...response.output,
                              vectors: `[${response.output.vectors.length} vectors omitted]`,
                            },
                          }
                        : response
                    }
                  />
                )}
              </>
            )}
          </div>
        </Card>
      </div>
    </Page>
  );
}

// Folds one stream event into the response shown on the page. Text arrives in deltas; usage,
// attempts and the redaction summary arrive with done.
function applyEvent(r: AIResponse | null, e: StreamEvent, onError: (err: unknown) => void): AIResponse | null {
  if (e.type === 'start') {
    return {
      requestId: e.requestId,
      correlationId: e.correlationId,
      capability: e.capability,
      model: e.model,
      ...(e.prompt && { prompt: e.prompt }),
      output: { type: 'text', text: '' },
      truncated: false,
      usage: { source: 'unavailable' },
      attempts: [],
    };
  }
  if (r === null) return r;
  if (e.type === 'delta') {
    return { ...r, output: { type: 'text', text: (r.output.type === 'text' ? r.output.text : '') + e.text } };
  }
  if (e.type === 'done') {
    return { ...r, usage: e.usage, attempts: e.attempts, ...(e.redaction && { redaction: e.redaction }) };
  }
  onError(new ApiError(0, e.error.code, e.error.message, e.error.correlationId, [], e.error.retryable));
  return r;
}

function RedactionResult({ summary }: { summary: NonNullable<AIResponse['redaction']> }) {
  const entries = Object.entries(summary.entities);
  return (
    <Callout>
      <div className="stack" style={{ gap: 6 }}>
        <span>
          PII was replaced by placeholders before the model (
          {summary.engine === 'full' ? 'detector service' : 'rules only: the detector was unavailable'},{' '}
          {summary.language}
          {summary.documentMode ? `, files as ${summary.documentMode}` : ''}).
          {summary.restored !== undefined &&
            ` Restored ${summary.restored} value(s) in the answer${summary.unresolved ? `; ${summary.unresolved} placeholder(s) could not be matched` : ''}.`}
        </span>
        <div className="chips">
          {entries.length === 0 ? (
            <span className="muted small">Nothing was found.</span>
          ) : (
            entries.map(([type, n]) => (
              <Badge key={type}>
                {type} × {n}
              </Badge>
            ))
          )}
        </div>
      </div>
    </Callout>
  );
}
