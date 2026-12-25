import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { parseRetryAfter } from '../../ai/contracts/index.js';
import { type Secret } from '../../config/index.js';
import { PortkeyHttp, type PortkeyRequest } from './portkey-http.js';

export type PortkeyAdminErrorKind =
  | 'unauthorized' // 401/403: key invalid or lacks the scope
  | 'not_found'
  | 'conflict' // 409, e.g. slug already exists
  | 'invalid' // other 4xx
  | 'rate_limited' // 429 after bounded retries
  | 'unavailable' // 5xx, network, timeout
  | 'malformed'; // unexpected response shape

// Safe to log: operation, kind and status only. Never request bodies (they can hold provider
// keys), Portkey keys or response bodies.
export class PortkeyAdminError extends Error {
  constructor(
    readonly operation: string,
    readonly kind: PortkeyAdminErrorKind,
    readonly status: number | undefined,
    options?: { cause?: unknown },
  ) {
    super(`Portkey ${operation} failed: ${kind}${status === undefined ? '' : ` (HTTP ${status})`}`, options);
    this.name = 'PortkeyAdminError';
  }
}

export interface PortkeyAdminOptions {
  readonly baseUrl: string;
  // Workspace service key scoped to workspace_integrations.* and providers.* (ADR 0005 §6).
  readonly apiKey: Secret;
  readonly workspaceId: string;
  readonly requestTimeoutMs?: number;
  // Bounded retry for HTTP 429 (Portkey publishes no limits, so back off).
  readonly maxAttempts?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export interface CreateIntegrationInput {
  readonly slug: string;
  readonly name: string;
  // Portkey AI provider ID, e.g. "openai", "anthropic".
  readonly aiProviderId: string;
  readonly key: Secret;
}

export interface IntegrationSummary {
  readonly slug: string;
  readonly status: string | undefined;
  // Last four characters of Portkey's masked_key, if present. Never the key.
  readonly keyHint: string | undefined;
}

const createdSchema = z.object({ id: z.string().min(1), slug: z.string().min(1) });
const providerSchema = z.object({ slug: z.string().min(1) });
const integrationSchema = z.object({
  slug: z.string().min(1),
  status: z.string().optional(),
  masked_key: z.string().nullish(),
});

// Portkey control-plane operations for one environment workspace: Integrations + Providers
// only (ADR 0005). Endpoints verified 2026-10-25 against Portkey's OpenAPI spec
// (github.com/Portkey-AI/openapi openapi.yaml). Used by the BYOK lifecycle and the
// opt-in live tests; consumers outside src/gateway/portkey must use a provider-neutral port.
export class PortkeyAdminClient {
  private readonly http: PortkeyHttp;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(private readonly options: PortkeyAdminOptions) {
    this.http = new PortkeyHttp(options.baseUrl, options.requestTimeoutMs ?? 30_000);
    this.maxAttempts = options.maxAttempts ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 10_000;
  }

  // POST /integrations — a workspace-level integration holding the provider key.
  async createIntegration(input: CreateIntegrationInput, signal: AbortSignal): Promise<{ id: string; slug: string }> {
    const body = await this.call(
      'createIntegration',
      {
        method: 'POST',
        path: '/integrations',
        body: {
          name: input.name,
          slug: input.slug,
          ai_provider_id: input.aiProviderId,
          key: input.key.reveal(),
          workspace_id: this.options.workspaceId,
        },
      },
      signal,
    );
    return parse('createIntegration', createdSchema, body);
  }

  // PUT /integrations/{slug} with a new key. The provider slug stays stable.
  async rotateIntegrationKey(slug: string, key: Secret, signal: AbortSignal): Promise<void> {
    await this.call(
      'rotateIntegrationKey',
      { method: 'PUT', path: `/integrations/${encodeURIComponent(slug)}`, body: { key: key.reveal() } },
      signal,
    );
  }

  // GET /integrations/{slug}. Portkey never returns the key, only masked_key.
  async getIntegration(slug: string, signal: AbortSignal): Promise<IntegrationSummary> {
    const body = await this.call(
      'getIntegration',
      { method: 'GET', path: `/integrations/${encodeURIComponent(slug)}` },
      signal,
    );
    const parsed = parse('getIntegration', integrationSchema, body);
    const masked = parsed.masked_key ?? undefined;
    return { slug: parsed.slug, status: parsed.status, keyHint: masked === undefined ? undefined : masked.slice(-4) };
  }

  // DELETE /integrations/{slug}. Delete providers first.
  async deleteIntegration(slug: string, signal: AbortSignal): Promise<void> {
    await this.call(
      'deleteIntegration',
      { method: 'DELETE', path: `/integrations/${encodeURIComponent(slug)}` },
      signal,
    );
  }

  // PUT /integrations/{slug}/workspaces. create_default_provider defaults to true in Portkey;
  // we disable it and create our own provider with a deterministic slug.
  async enableForWorkspace(slug: string, signal: AbortSignal): Promise<void> {
    await this.call(
      'enableForWorkspace',
      {
        method: 'PUT',
        path: `/integrations/${encodeURIComponent(slug)}/workspaces`,
        body: { workspaces: [{ id: this.options.workspaceId, enabled: true }], create_default_provider: false },
      },
      signal,
    );
  }

  // POST /providers — what inference addresses as "@{slug}/{model}".
  async createProvider(
    input: { slug: string; name: string; integrationSlug: string },
    signal: AbortSignal,
  ): Promise<{ id: string; slug: string }> {
    const body = await this.call(
      'createProvider',
      {
        method: 'POST',
        path: '/providers',
        body: {
          name: input.name,
          slug: input.slug,
          integration_id: input.integrationSlug,
          workspace_id: this.options.workspaceId,
        },
      },
      signal,
    );
    return parse('createProvider', createdSchema, body);
  }

  // GET /providers/{slug}?workspace_id=. Resolves when the provider exists.
  async getProvider(slug: string, signal: AbortSignal): Promise<{ slug: string }> {
    const body = await this.call(
      'getProvider',
      {
        method: 'GET',
        path: `/providers/${encodeURIComponent(slug)}`,
        query: { workspace_id: this.options.workspaceId },
      },
      signal,
    );
    return parse('getProvider', providerSchema, body);
  }

  // DELETE /providers/{slug}?workspace_id= (path parameter is the provider slug).
  async deleteProvider(slug: string, signal: AbortSignal): Promise<void> {
    await this.call(
      'deleteProvider',
      {
        method: 'DELETE',
        path: `/providers/${encodeURIComponent(slug)}`,
        query: { workspace_id: this.options.workspaceId },
      },
      signal,
    );
  }

  private async call(
    operation: string,
    request: Omit<PortkeyRequest, 'apiKey'>,
    signal: AbortSignal,
  ): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await this.http.send({ ...request, apiKey: this.options.apiKey }, signal);
      } catch (err: unknown) {
        if (signal.aborted) throw err;
        throw new PortkeyAdminError(operation, 'unavailable', undefined, { cause: err });
      }
      if (response.status >= 200 && response.status <= 299) return response.body;
      if (response.status === 429 && attempt < this.maxAttempts) {
        const hinted = parseRetryAfter(response.headers.get('retry-after'));
        const backoff = hinted ?? this.baseBackoffMs * 2 ** (attempt - 1);
        await sleep(Math.min(backoff, this.maxBackoffMs), undefined, { signal });
        continue;
      }
      throw new PortkeyAdminError(operation, kindFor(response.status), response.status);
    }
  }
}

function kindFor(status: number): PortkeyAdminErrorKind {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'invalid';
}

function parse<T>(operation: string, schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new PortkeyAdminError(operation, 'malformed', undefined);
  return parsed.data;
}
