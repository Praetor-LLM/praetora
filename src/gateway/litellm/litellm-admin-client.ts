import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { parseRetryAfter } from '../../ai/contracts/index.js';
import { type Secret } from '../../config/index.js';
import { LiteLlmHttp, type LiteLlmRequest } from './litellm-http.js';

export type LiteLlmAdminErrorKind =
  | 'unauthorized' // 401/403: key invalid or not a proxy admin
  | 'not_found'
  | 'conflict' // 409, e.g. credential name already exists
  | 'invalid' // other 4xx
  | 'rate_limited' // 429 after bounded retries
  | 'unavailable' // 5xx, network, timeout
  | 'malformed'; // unexpected response shape

// Safe to log: operation, kind and status only. Never request bodies (they can hold provider
// keys), LiteLLM keys or response bodies.
export class LiteLlmAdminError extends Error {
  constructor(
    readonly operation: string,
    readonly kind: LiteLlmAdminErrorKind,
    readonly status: number | undefined,
    options?: { cause?: unknown },
  ) {
    super(`LiteLLM ${operation} failed: ${kind}${status === undefined ? '' : ` (HTTP ${status})`}`, options);
    this.name = 'LiteLlmAdminError';
  }
}

export interface LiteLlmAdminOptions {
  readonly baseUrl: string;
  // Key with proxy-admin rights: LiteLLM requires them to attach a stored credential to a model
  // (ADR 0024 §7).
  readonly apiKey: Secret;
  readonly requestTimeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export interface CreateCredentialInput {
  readonly name: string;
  // LiteLLM provider ID, e.g. "openai", "gemini".
  readonly provider: string;
  readonly key: Secret;
}

export interface CreateWildcardModelInput {
  // Model id and model group prefix; requests address "<id>/<model>".
  readonly id: string;
  readonly provider: string;
  readonly credentialName: string;
}

export interface SearchToolInput {
  readonly name: string;
  // LiteLLM search_provider, e.g. "brave".
  readonly provider: string;
  readonly key: Secret;
}

const searchToolsSchema = z.object({
  search_tools: z.array(
    z.object({
      search_tool_id: z.string().min(1).nullish(),
      search_tool_name: z.string(),
      litellm_params: z.record(z.string(), z.unknown()).nullish(),
    }),
  ),
});
const credentialViewSchema = z.object({
  credential_name: z.string().min(1),
  credential_values: z.record(z.string(), z.unknown()).optional(),
});
const modelInfoSchema = z.object({ data: z.array(z.unknown()) });
// get_masked_values(unmasked_length=4, number_of_asterisks=4): two leading and two trailing
// characters around four asterisks (proxy/credential_endpoints/endpoints.py, v1.113.2).
const MASKED_KEY_PATTERN = /^.{2}\*{4}(.{2})$/s;

// LiteLLM proxy management operations used for BYOK: named credentials and database-stored
// wildcard deployments (ADR 0024). Endpoints verified 2026-12-11 against LiteLLM v1.113.2 source
// (proxy/credential_endpoints/endpoints.py, proxy/management_endpoints/model_management_endpoints.py,
// proxy/proxy_server.py model_info_v1).
export class LiteLlmAdminClient {
  private readonly http: LiteLlmHttp;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(private readonly options: LiteLlmAdminOptions) {
    this.http = new LiteLlmHttp(options.baseUrl, options.requestTimeoutMs ?? 30_000);
    this.maxAttempts = options.maxAttempts ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 10_000;
  }

  // POST /credentials — stored encrypted in LiteLLM's database. 409 when the name exists.
  async createCredential(input: CreateCredentialInput, signal: AbortSignal): Promise<void> {
    await this.call(
      'createCredential',
      {
        method: 'POST',
        path: '/credentials',
        body: {
          credential_name: input.name,
          credential_values: { api_key: input.key.reveal() },
          credential_info: { custom_llm_provider: input.provider },
        },
      },
      signal,
    );
  }

  // PATCH /credentials/{name} with a new key. Deployments resolve the credential on every call.
  async updateCredentialKey(name: string, key: Secret, signal: AbortSignal): Promise<void> {
    await this.call(
      'updateCredentialKey',
      {
        method: 'PATCH',
        path: `/credentials/${encodeURIComponent(name)}`,
        body: { credential_info: {}, credential_values: { api_key: key.reveal() } },
      },
      signal,
    );
  }

  // GET /credentials/by_name/{name}. Returns the last two characters of LiteLLM's masked key,
  // if it reports one in the expected form. Never the key.
  async getCredentialKeyHint(name: string, signal: AbortSignal): Promise<string | undefined> {
    const body = await this.call(
      'getCredential',
      { method: 'GET', path: `/credentials/by_name/${encodeURIComponent(name)}` },
      signal,
    );
    const masked = parse('getCredential', credentialViewSchema, body).credential_values?.api_key;
    return typeof masked === 'string' ? MASKED_KEY_PATTERN.exec(masked)?.[1] : undefined;
  }

  // DELETE /credentials/{name}. 404 when it does not exist.
  async deleteCredential(name: string, signal: AbortSignal): Promise<void> {
    await this.call('deleteCredential', { method: 'DELETE', path: `/credentials/${encodeURIComponent(name)}` }, signal);
  }

  // POST /model/new — a wildcard deployment "<id>/*" → "<provider>/*" using the named
  // credential, with provider-client retries off (retries belong to the platform).
  async createWildcardModel(input: CreateWildcardModelInput, signal: AbortSignal): Promise<void> {
    await this.call(
      'createModel',
      {
        method: 'POST',
        path: '/model/new',
        body: {
          model_name: `${input.id}/*`,
          litellm_params: {
            model: `${input.provider}/*`,
            litellm_credential_name: input.credentialName,
            max_retries: 0,
          },
          model_info: { id: input.id },
        },
      },
      signal,
    );
  }

  // GET /v1/model/info?litellm_model_id=. LiteLLM answers 400 (not 404) for an unknown id, so
  // both mean "absent".
  async modelExists(id: string, signal: AbortSignal): Promise<boolean> {
    try {
      const body = await this.call(
        'getModel',
        { method: 'GET', path: '/v1/model/info', query: { litellm_model_id: id } },
        signal,
      );
      return parse('getModel', modelInfoSchema, body).data.length > 0;
    } catch (err: unknown) {
      if (err instanceof LiteLlmAdminError && (err.kind === 'not_found' || err.kind === 'invalid')) return false;
      throw err;
    }
  }

  // POST /model/delete {id}. LiteLLM answers 400 for an unknown id; callers check modelExists.
  async deleteModel(id: string, signal: AbortSignal): Promise<void> {
    await this.call('deleteModel', { method: 'POST', path: '/model/delete', body: { id } }, signal);
  }

  // GET /search_tools/list, filtered by exact name (ADR 0032). LiteLLM generates tool IDs, so the
  // name is how ours are found. Keys come back masked like credentials. Endpoints verified
  // 2026-12-22 against v1.113.2 source (proxy/search_endpoints/search_tool_management.py).
  async findSearchTools(name: string, signal: AbortSignal): Promise<{ id: string; keyHint: string | undefined }[]> {
    const body = await this.call('listSearchTools', { method: 'GET', path: '/search_tools/list' }, signal);
    return parse('listSearchTools', searchToolsSchema, body)
      .search_tools.filter((t) => t.search_tool_name === name && typeof t.search_tool_id === 'string')
      .map((t) => {
        const masked = t.litellm_params?.api_key;
        return {
          id: t.search_tool_id!,
          keyHint: typeof masked === 'string' ? MASKED_KEY_PATTERN.exec(masked)?.[1] : undefined,
        };
      });
  }

  // POST /search_tools. The response echoes the key in clear text, so the body is dropped here.
  async createSearchTool(tool: SearchToolInput, signal: AbortSignal): Promise<void> {
    await this.call('createSearchTool', { method: 'POST', path: '/search_tools', body: searchToolBody(tool) }, signal);
  }

  // PUT /search_tools/{id} replaces the whole definition. The response is dropped as above.
  async updateSearchTool(id: string, tool: SearchToolInput, signal: AbortSignal): Promise<void> {
    await this.call(
      'updateSearchTool',
      { method: 'PUT', path: `/search_tools/${encodeURIComponent(id)}`, body: searchToolBody(tool) },
      signal,
    );
  }

  // DELETE /search_tools/{id}. 404 when it does not exist.
  async deleteSearchTool(id: string, signal: AbortSignal): Promise<void> {
    await this.call('deleteSearchTool', { method: 'DELETE', path: `/search_tools/${encodeURIComponent(id)}` }, signal);
  }

  private async call(
    operation: string,
    request: Omit<LiteLlmRequest, 'apiKey'>,
    signal: AbortSignal,
  ): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await this.http.send({ ...request, apiKey: this.options.apiKey }, signal);
      } catch (err: unknown) {
        if (signal.aborted) throw err;
        throw new LiteLlmAdminError(operation, 'unavailable', undefined, { cause: err });
      }
      if (response.status >= 200 && response.status <= 299) return response.body;
      if (response.status === 429 && attempt < this.maxAttempts) {
        const hinted = parseRetryAfter(response.headers.get('retry-after'));
        const backoff = hinted ?? this.baseBackoffMs * 2 ** (attempt - 1);
        await sleep(Math.min(backoff, this.maxBackoffMs), undefined, { signal });
        continue;
      }
      throw new LiteLlmAdminError(operation, kindFor(response.status), response.status);
    }
  }
}

function searchToolBody(tool: SearchToolInput): unknown {
  return {
    search_tool: {
      search_tool_name: tool.name,
      litellm_params: { search_provider: tool.provider, api_key: tool.key.reveal(), max_retries: 0 },
    },
  };
}

function kindFor(status: number): LiteLlmAdminErrorKind {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'invalid';
}

function parse<T>(operation: string, schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new LiteLlmAdminError(operation, 'malformed', undefined);
  return parsed.data;
}
