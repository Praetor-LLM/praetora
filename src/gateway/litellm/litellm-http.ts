import { type Secret } from '../../config/index.js';

// Header names verified 2026-12-11 against LiteLLM v1.113.2 source:
// - the proxy reads its key from `Authorization: Bearer` (litellm/proxy/auth/user_api_key_auth.py);
// - `x-litellm-trace-id` groups the calls of one logical request (proxy/litellm_pre_call_utils.py
//   _EXPLICIT_SESSION_HEADERS). See docs/litellm-adapter.md.
export const LITELLM_HEADERS = {
  authorization: 'authorization',
  traceId: 'x-litellm-trace-id',
} as const;

// Responses larger than this are rejected rather than buffered (256 embeddings of 3072
// dimensions serialize to roughly 16 MB).
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

export interface LiteLlmRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly apiKey: Secret;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
}

export interface LiteLlmResponse {
  readonly status: number;
  readonly headers: Headers;
  // Parsed JSON body; undefined for empty or non-JSON bodies.
  readonly body: unknown;
}

// Thrown when the response cannot be read safely (too large, not JSON on success). Carries no
// body content.
export class LiteLlmResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'LiteLlmResponseError';
  }
}

// Minimal LiteLLM proxy HTTP client on Node's fetch: no SDK dependency, bounded by `signal` and
// `timeoutMs`, and never echoes request bodies, keys or response bodies in errors.
export class LiteLlmHttp {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  // Opens a streaming request (ADR 0023). The client timeout covers the wait for response
  // headers only; afterwards `signal` alone bounds the stream. The caller must consume or cancel
  // the body. Non-2xx responses are read (bounded) and returned like send().
  async open(
    request: LiteLlmRequest,
    signal: AbortSignal,
  ): Promise<{ ok: true; response: Response } | { ok: false; response: LiteLlmResponse }> {
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new DOMException('LiteLLM did not respond in time', 'TimeoutError')),
      this.timeoutMs,
    );
    let response: Response;
    try {
      response = await fetch(new URL(`${this.baseUrl}${request.path}`), {
        method: request.method,
        headers: {
          accept: 'text/event-stream',
          'content-type': 'application/json',
          ...request.headers,
          [LITELLM_HEADERS.authorization]: `Bearer ${request.apiKey.reveal()}`,
        },
        body: JSON.stringify(request.body),
        signal: AbortSignal.any([signal, timeout.signal]),
        redirect: 'error',
      });
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) return { ok: true, response };
    const text = await readLimited(response, MAX_ERROR_BYTES);
    return {
      ok: false,
      response: { status: response.status, headers: response.headers, body: parseOrUndefined(text) },
    };
  }

  // Rejects with the abort reason when `signal` or the client timeout fires, with a TypeError
  // for network failures, or with LiteLlmResponseError. Any HTTP status resolves.
  async send(request: LiteLlmRequest, signal: AbortSignal): Promise<LiteLlmResponse> {
    const url = new URL(`${this.baseUrl}${request.path}`);
    for (const [k, v] of Object.entries(request.query ?? {})) url.searchParams.set(k, v);
    const combined = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    const response = await fetch(url, {
      method: request.method,
      headers: {
        accept: 'application/json',
        ...(request.body !== undefined && { 'content-type': 'application/json' }),
        ...request.headers,
        [LITELLM_HEADERS.authorization]: `Bearer ${request.apiKey.reveal()}`,
      },
      ...(request.body !== undefined && { body: JSON.stringify(request.body) }),
      signal: combined,
      redirect: 'error',
    });
    const text = await readLimited(response, MAX_RESPONSE_BYTES);
    const body = parseOrUndefined(text);
    if (response.ok && text.length > 0 && body === undefined) {
      throw new LiteLlmResponseError('LiteLLM returned a non-JSON response', response.status);
    }
    return { status: response.status, headers: response.headers, body };
  }
}

function parseOrUndefined(text: string): unknown {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new LiteLlmResponseError('LiteLLM response exceeds the size limit', response.status);
  }
  if (response.body === null) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new LiteLlmResponseError('LiteLLM response exceeds the size limit', response.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
