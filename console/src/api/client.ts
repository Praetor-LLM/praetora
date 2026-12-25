import { ID_PATTERN } from './types';

// Transport for product console pages. The console implementation is ConsoleApi (tenant routes
// with the signed-in user's session, ADR 0021); tests use an in-memory fake. Pages call typed
// helpers in endpoints.ts, never fetch directly. The console never holds a platform API key.

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

// Tenant claims sent as headers. They are claims: the API validates them against the key's
// product, stored relationships and allowances, and the resolved context comes back from
// GET /v1/context (docs/tenancy-and-authorization.md).
export interface TenantClaims {
  readonly customerTenantId?: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly actorId?: string;
}

export interface Api {
  readonly mode: 'live' | 'demo';
  readonly claims: TenantClaims;
  request<T>(method: HttpMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
  // POSTs to a server-sent-events route and passes each event to onEvent in order. Errors before
  // the stream starts throw ApiError, as request does.
  stream(
    path: string,
    body: unknown,
    onEvent: (type: string, data: unknown) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  // A client for the same credential acting in another tenant context.
  withClaims(claims: TenantClaims): Api;
}

export interface ApiErrorDetail {
  readonly path: string;
  readonly message: string;
}

// The platform's stable error envelope: { error: { code, message, correlationId, details?,
// retryable?, retryAfterMs? } }. Messages are generic by design and never contain secrets.
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly correlationId: string | null = null,
    readonly details: readonly ApiErrorDetail[] = [],
    readonly retryable = false,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function claimsToHeaders(claims: TenantClaims): Record<string, string> {
  const headers: Record<string, string> = {};
  if (claims.customerTenantId) headers['x-customer-tenant-id'] = claims.customerTenantId;
  if (claims.resourceType && claims.resourceId) {
    headers['x-resource-type'] = claims.resourceType;
    headers['x-resource-id'] = claims.resourceId;
  }
  if (claims.actorId) headers['x-actor-id'] = claims.actorId;
  return headers;
}

// Returns the names of claims that are not valid IDs (never the values).
export function invalidClaims(claims: TenantClaims): string[] {
  const bad: string[] = [];
  for (const [name, value] of Object.entries(claims) as [keyof TenantClaims, string | undefined][]) {
    if (value !== undefined && value !== '' && !ID_PATTERN.test(value)) bad.push(name);
  }
  if (Boolean(claims.resourceType) !== Boolean(claims.resourceId)) bad.push('resourceScope');
  return bad;
}

interface ErrorEnvelope {
  error?: {
    code?: unknown;
    message?: unknown;
    correlationId?: unknown;
    details?: unknown;
    retryable?: unknown;
    retryAfterMs?: unknown;
  };
}

export async function toApiError(response: Response): Promise<ApiError> {
  let body: ErrorEnvelope = {};
  try {
    body = (await response.json()) as ErrorEnvelope;
  } catch {
    // Not JSON (e.g. a proxy error page); fall through to a generic error.
  }
  const e = body.error ?? {};
  const details = Array.isArray(e.details)
    ? e.details.filter(
        (d): d is ApiErrorDetail =>
          typeof d === 'object' &&
          d !== null &&
          typeof (d as ApiErrorDetail).path === 'string' &&
          typeof (d as ApiErrorDetail).message === 'string',
      )
    : [];
  return new ApiError(
    response.status,
    typeof e.code === 'string' ? e.code : `http_${response.status}`,
    typeof e.message === 'string' ? e.message : `Request failed (${response.status})`,
    typeof e.correlationId === 'string' ? e.correlationId : response.headers.get('x-request-id'),
    details,
    e.retryable === true,
    typeof e.retryAfterMs === 'number' ? e.retryAfterMs : null,
  );
}

// Public health probes (no credential).
export async function fetchHealth(
  path: '/health/live' | '/health/ready',
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): Promise<{ ok: boolean; status: number; body: unknown }> {
  try {
    const response = await fetchImpl(path, { cache: 'no-store', credentials: 'omit' });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { ok: response.ok, status: response.status, body };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}
