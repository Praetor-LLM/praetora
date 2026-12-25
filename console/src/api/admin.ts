import { ApiError, claimsToHeaders, type TenantClaims, toApiError } from './client';
import type { GroupBy, PlatformAction, UsageSummaryRow } from './types';

// Client for the platform administration API (/v1/admin, ADR 0020). Administrators are
// authenticated by an HttpOnly session cookie the browser sends automatically; the console never
// sees the session token. Every request carries the client header, and changes carry the
// anti-CSRF token returned by the API.

export const ADMIN_PERMISSIONS = [
  'admins:read',
  'admins:manage',
  'tenants:read',
  'tenants:manage',
  'keys:read',
  'keys:manage',
  'grants:read',
  'grants:manage',
  'operations:run',
  'monitoring:read',
  'audit:read',
  'consoles:read',
  'consoles:manage',
] as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

export const ADMIN_ROLES = ['owner', 'admin', 'operator', 'viewer', 'member', 'custom'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

// Mirrors ROLE_PERMISSIONS in src/admin-auth/admin-permissions.ts.
export const ROLE_PERMISSIONS: Record<Exclude<AdminRole, 'custom'>, readonly AdminPermission[]> = {
  owner: ADMIN_PERMISSIONS,
  admin: ADMIN_PERMISSIONS.filter((p) => p !== 'admins:manage'),
  operator: [
    'tenants:read',
    'tenants:manage',
    'keys:read',
    'keys:manage',
    'grants:read',
    'grants:manage',
    'operations:run',
    'monitoring:read',
    'consoles:read',
  ],
  viewer: ['admins:read', 'tenants:read', 'keys:read', 'grants:read', 'monitoring:read', 'audit:read', 'consoles:read'],
  member: [],
};

export const ROLE_SUMMARY: Record<AdminRole, string> = {
  owner: 'Everything, including managing users. Full access to every product console.',
  admin: 'Everything except managing users. Full access to every product console.',
  operator: 'Onboards tenants, issues keys and grants, runs operations and monitors. Read-only product consoles.',
  viewer: 'Read-only: tenants, keys, grants, monitoring, audit trails and product consoles.',
  member: 'Home, Docs and My security. Organization memberships and direct grants open product consoles.',
  custom: 'A hand-picked set of permissions.',
};

export const PERMISSION_DESCRIPTIONS: Record<AdminPermission, string> = {
  'admins:read': 'See administrator accounts',
  'admins:manage': 'Create, change, disable and reset administrators',
  'tenants:read': 'See products and customers',
  'tenants:manage': 'Create products and customers, change their status',
  'keys:read': 'See platform API keys (never secrets)',
  'keys:manage': 'Issue and revoke platform API keys',
  'grants:read': 'See access grants',
  'grants:manage': 'Create and delete access grants',
  'operations:run': 'Run maintenance such as credential reconciliation',
  'monitoring:read': 'See platform and product usage and health',
  'audit:read': 'Read the user and product audit trails',
  'consoles:read': 'Open every product console read-only',
  'consoles:manage': 'Open every product console with full access',
};

export type SessionStage = 'password_change' | 'mfa_enrollment' | 'mfa' | 'active';

export interface AdminAccount {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly role: AdminRole;
  readonly permissions: readonly AdminPermission[];
  readonly status: 'active' | 'disabled';
  readonly mfaEnabled: boolean;
  readonly mustChangePassword: boolean;
  readonly locked: boolean;
  readonly lastLoginAt: string | null;
  readonly createdAt: string;
}

export interface AdminSessionInfo {
  readonly stage: SessionStage;
  readonly csrfToken: string;
  readonly admin: AdminAccount;
  readonly session: { readonly id: string; readonly createdAt: string; readonly expiresAt: string };
  readonly stepUpValidUntil: string | null;
  readonly idleTimeoutMinutes: number;
  readonly recoveryCodesRemaining: number | null;
}

export type OrganizationRole = 'owner' | 'admin' | 'viewer';
export interface Organization {
  id: string;
  status: 'active' | 'suspended';
  policyRevision: number;
  entitled: boolean;
  platformFunding: boolean;
  allowedModels: string[] | null;
  dailyRequests: number | null;
  retrieval: boolean;
  monthlyBudgetUsd: number | null;
}
export interface Membership {
  adminId: string;
  role: OrganizationRole;
}
export interface Invitation {
  id: string;
  role: OrganizationRole;
  expiresAt: string;
}
export interface OwnSession {
  readonly id: string;
  readonly current: boolean;
  readonly stage: SessionStage;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export interface ProductRow {
  readonly alias?: string;
  readonly id: string;
  readonly status: 'active' | 'suspended';
  readonly customerCount: number;
  readonly activeKeyCount: number;
  readonly createdAt: string;
}

export interface ProductDetail {
  readonly id: string;
  readonly status: 'active' | 'suspended';
  readonly customerCount: number;
  readonly activeKeyCount: number;
  readonly grantCount: number;
  readonly credentialsByStatus: Readonly<Record<string, number>>;
}

export interface CustomerRow {
  readonly id: string;
  readonly productTenantId: string;
  readonly parentCustomerTenantId: string | null;
  readonly status: 'active' | 'suspended';
}

export interface GrantRow {
  readonly id: string;
  readonly granteeCustomerTenantId: string | null;
  readonly targetCustomerTenantId: string | null;
  readonly includeResourceScoped: boolean;
  readonly actions: readonly PlatformAction[];
}

export interface KeyRow {
  readonly keyId: string;
  readonly name: string;
  readonly scopes: readonly PlatformAction[];
  readonly status: 'active' | 'revoked';
  readonly expiresAt: string | null;
  readonly allowedCustomerTenantIds: readonly string[] | null;
  readonly allowedResourceTypes: readonly string[] | null;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface AdminAuditEvent {
  readonly id: string;
  readonly occurredAt: string;
  readonly actorAdminId: string | null;
  readonly actorUsername: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly outcome: 'success' | 'failure' | 'denied';
  readonly ipAddress: string | null;
  readonly correlationId: string;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
}

export interface TenantAuditEvent {
  readonly id: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly outcome: string;
  readonly actorId: string | null;
  readonly apiKeyId: string | null;
  readonly correlationId: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

export interface PlatformOverview {
  readonly products: { total: number; active: number; suspended: number; customers: number };
  readonly usage: {
    readonly last24h: { requests: number; failed: number; totalTokens: number };
    readonly last7d: { requests: number; failed: number; totalTokens: number };
    readonly topProducts7d: readonly {
      productTenantId: string | null;
      requests: number;
      failed: number;
      totalTokens: number;
    }[];
  };
  readonly credentialsByStatus: Readonly<Record<string, number>>;
  readonly jobs: { queued: number; running: number; oldestQueuedAgeMs: number };
  readonly admins: { total: number; active: number; withoutMfa: number };
}

export interface ConsoleProductAccess {
  readonly scopes: readonly PlatformAction[];
  readonly allowedCustomerTenantIds: readonly string[] | null;
  readonly source: 'role' | 'grant';
}

export interface MyProduct {
  readonly productTenantId: string;
  readonly status: string;
  readonly access: ConsoleProductAccess;
}

export interface ProductAccessGrant {
  readonly productTenantId: string;
  readonly scopes: readonly PlatformAction[];
  readonly allowedCustomerTenantIds: readonly string[] | null;
  readonly updatedAt: string;
}

export interface UserProductAccess {
  readonly roleAccess: 'manage' | 'read' | null;
  readonly grants: readonly ProductAccessGrant[];
}

export type AdminGroupBy = GroupBy | 'product';

export interface AdminUsageSummary {
  readonly from: string;
  readonly to: string;
  readonly groupBy: readonly AdminGroupBy[];
  readonly rows: readonly (Omit<UsageSummaryRow, 'group'> & { group: Partial<Record<AdminGroupBy, string | null>> })[];
  readonly requestsWithoutUsage: number;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export class AdminClient {
  csrf: string | null = null;

  constructor(
    private readonly transport: typeof fetch = (...args) => fetch(...args),
    readonly organizationId?: string,
  ) {
    if (organizationId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(organizationId))
      throw new Error('Invalid organization');
  }

  private readonly lifetime = new AbortController();
  private readonly invalidations = new Set<(reason: 'expired' | 'denied') => void>();

  withOrganization(id?: string) {
    return new AdminClient(this.transport, id);
  }

  dispose() {
    this.lifetime.abort();
    this.forgetCsrf();
    this.invalidations.clear();
  }

  onInvalidation(listener: (reason: 'expired' | 'denied') => void) {
    this.invalidations.add(listener);
    return () => {
      this.invalidations.delete(listener);
    };
  }

  private async fetchImpl(path: string, init: RequestInit) {
    const signal = init.signal ? AbortSignal.any([init.signal, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    const fetcher = this.transport;
    const response = await fetcher(path, { ...init, signal });
    signal.throwIfAborted();
    return response;
  }

  private async failure(response: Response) {
    const error = await toApiError(response);
    if (error.code === 'admin_unauthenticated' || (this.organizationId && response.status === 401)) {
      this.invalidations.forEach((listener) => listener('expired'));
    } else if (this.organizationId && error.code === 'admin_forbidden') {
      this.invalidations.forEach((listener) => listener('denied'));
    }
    return error;
  }

  forgetCsrf(): void {
    this.csrf = null;
  }

  async request<T>(method: Method, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json', 'x-praetor-admin': '1' };
    if (this.organizationId !== undefined) {
      if (/^\/(?:products|team|reports)(?:\/|$|\?)/.test(path)) headers['x-praetor-organization'] = this.organizationId;
      else if (!path.startsWith('/auth/'))
        throw new ApiError(403, 'admin_forbidden', 'Installation access unavailable');
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && this.csrf !== null) headers['x-csrf-token'] = this.csrf;
    let response: Response;
    try {
      response = await this.fetchImpl(`/v1/admin${path}`, {
        method,
        headers,
        ...(body !== undefined && { body: JSON.stringify(body) }),
        credentials: 'same-origin',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      throw new ApiError(0, 'network_error', 'The platform API could not be reached');
    }
    if (!response.ok) throw await this.failure(response);
    if (response.status === 204) return undefined as T;
    const json = (await response.json()) as T;
    this.lifetime.signal.throwIfAborted();
    const token = (json as { csrfToken?: unknown } | null)?.csrfToken;
    if (typeof token === 'string') this.csrf = token;
    return json;
  }

  // A product console request (ADR 0021): a tenant route in a product's context, authenticated by
  // the session cookie. Never an API key.
  async tenantRequest<T>(
    productId: string,
    claims: TenantClaims,
    method: Method,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.tenantFetch(productId, claims, method, path, 'application/json', body, signal);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  // A streaming tenant route (server-sent events, e.g. POST /v1/playground/stream). Errors before
  // the stream starts are JSON envelopes and throw ApiError; events are passed to onEvent in order.
  async tenantStream(
    productId: string,
    claims: TenantClaims,
    path: string,
    body: unknown,
    onEvent: (type: string, data: unknown) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await this.tenantFetch(productId, claims, 'POST', path, 'text/event-stream', body, signal);
    if (response.body === null) throw new ApiError(0, 'network_error', 'The stream ended without data');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (value !== undefined) buffer += value.replace(/\r\n/g, '\n');
      let end: number;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const parsed = parseEvent(block);
        if (parsed !== null) onEvent(parsed.type, parsed.data);
      }
      if (done) return;
    }
  }

  private async tenantFetch(
    productId: string,
    claims: TenantClaims,
    method: Method,
    path: string,
    accept: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (!path.startsWith('/v1/') || path.startsWith('/v1/admin'))
      throw new Error('Console requests must target tenant routes');
    const { 'x-actor-id': _actor, ...claimHeaders } = claimsToHeaders(claims);
    const headers: Record<string, string> = {
      Accept: accept,
      'x-praetor-admin': '1',
      'x-praetor-product': productId,
      ...(this.organizationId && { 'x-praetor-organization': this.organizationId }),
      ...claimHeaders,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && this.csrf !== null) headers['x-csrf-token'] = this.csrf;
    let response: Response;
    try {
      response = await this.fetchImpl(path, {
        method,
        headers,
        ...(body !== undefined && { body: JSON.stringify(body) }),
        ...(signal && { signal }),
        credentials: 'same-origin',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new ApiError(0, 'network_error', 'The platform API could not be reached');
    }
    if (!response.ok) throw await this.failure(response);
    return response;
  }

  // ---- auth ---------------------------------------------------------------------------------
  memberships = () =>
    this.request<{ memberships: { organizationId: string; role: OrganizationRole }[] }>('GET', '/auth/memberships');
  organizations = () =>
    this.request<{ organizations: Organization[]; memberships: (Membership & { organizationId: string })[] }>(
      'GET',
      '/organizations',
    );
  team = () =>
    this.request<{ members: (Membership & { username: string })[]; invitations: (Invitation & { adminId: string })[] }>(
      'GET',
      '/team',
    );
  invitations = () =>
    this.request<{ invitations: (Invitation & { organizationId: string })[] }>('GET', '/auth/invitations');
  exchange = (token: string) =>
    this.request<{ stage: SessionStage; csrfToken: string }>('POST', '/auth/login', { token });
  myProducts = () =>
    this.request<{ products: MyProduct[] }>('GET', this.organizationId ? '/team/products' : '/auth/products');
  login = (username: string, password: string) =>
    this.request<{ stage: SessionStage; csrfToken: string }>('POST', '/auth/login', { username, password });
  session = async () => {
    const session = await this.request<AdminSessionInfo>('GET', '/auth/session');
    if (this.organizationId === undefined || session.stage !== 'active') return session;
    const role = (await this.memberships()).memberships.find((m) => m.organizationId === this.organizationId)?.role;
    if (!role) throw new ApiError(403, 'admin_forbidden', 'Organization access unavailable');
    const permissions: AdminPermission[] = ['tenants:read', 'keys:read', 'grants:read', 'audit:read'];
    if (role === 'admin' || role === 'owner') permissions.push('tenants:manage', 'keys:manage', 'grants:manage');
    return { ...session, admin: { ...session.admin, permissions } };
  };
  mfa = (factor: { code: string } | { recoveryCode: string }) =>
    this.request<{ stage: SessionStage }>('POST', '/auth/mfa', factor);
  changePassword = (currentPassword: string, newPassword: string) =>
    this.request<{ stage: SessionStage }>('POST', '/auth/password', { currentPassword, newPassword });
  startEnrollment = () => this.request<{ secret: string; otpauthUri: string }>('POST', '/auth/mfa/enroll');
  confirmEnrollment = (code: string) =>
    this.request<{ stage: SessionStage; recoveryCodes: string[] }>('POST', '/auth/mfa/enroll/confirm', { code });
  stepUp = (factor: { code: string } | { recoveryCode: string }) =>
    this.request<{ stepUpValidUntil: string }>('POST', '/auth/step-up', factor);
  regenerateRecoveryCodes = () => this.request<{ recoveryCodes: string[] }>('POST', '/auth/recovery-codes');
  sessions = () => this.request<{ sessions: OwnSession[] }>('GET', '/auth/sessions');
  revokeSession = (id: string) =>
    this.request<{ revoked: boolean }>('POST', `/auth/sessions/${encodeURIComponent(id)}/revoke`);
  logout = () => this.request<{ signedOut: boolean }>('POST', '/auth/logout');

  // ---- administrators -----------------------------------------------------------------------
  admins = () => this.request<{ admins: AdminAccount[] }>('GET', '/admins');
  createAdmin = (body: { username: string; displayName: string; role: AdminRole; permissions?: AdminPermission[] }) =>
    this.request<{ admin: AdminAccount; temporaryPassword: string }>('POST', '/admins', body);
  updateAdmin = (id: string, body: { displayName?: string; role?: AdminRole; permissions?: AdminPermission[] }) =>
    this.request<AdminAccount>('PATCH', `/admins/${id}`, body);
  adminAction = (id: string, action: 'disable' | 'enable' | 'reset-mfa' | 'unlock') =>
    this.request<AdminAccount>('POST', `/admins/${id}/${action}`);
  resetAdminPassword = (id: string) =>
    this.request<{ admin: AdminAccount; temporaryPassword: string }>('POST', `/admins/${id}/reset-password`);
  productAccess = (id: string) => this.request<UserProductAccess>('GET', `/admins/${id}/product-access`);
  grantProductAccess = (
    id: string,
    productId: string,
    body: { scopes: PlatformAction[]; allowedCustomerTenantIds: string[] | null },
  ) => this.request<UserProductAccess>('PUT', `/admins/${id}/product-access/${encodeURIComponent(productId)}`, body);
  revokeProductAccess = (id: string, productId: string) =>
    this.request<UserProductAccess>('DELETE', `/admins/${id}/product-access/${encodeURIComponent(productId)}`);
  revokeAdminSessions = (id: string) => this.request<{ revoked: number }>('POST', `/admins/${id}/revoke-sessions`);

  // ---- tenants ------------------------------------------------------------------------------
  products = () => this.request<{ products: ProductRow[] }>('GET', '/products');
  createProduct = (id: string) => this.request<{ id: string; status: string }>('POST', '/products', { id });
  product = (id: string) => this.request<ProductDetail>('GET', `/products/${encodeURIComponent(id)}`);
  setProductStatus = (id: string, status: 'active' | 'suspended') =>
    this.request<{ id: string; status: string }>('PUT', `/products/${encodeURIComponent(id)}/status`, { status });
  customers = (productId: string) =>
    this.request<{ customers: CustomerRow[] }>('GET', `/products/${encodeURIComponent(productId)}/customers`);
  createCustomer = (productId: string, id: string, parentCustomerTenantId: string | null) =>
    this.request<CustomerRow>('POST', `/products/${encodeURIComponent(productId)}/customers`, {
      id,
      parentCustomerTenantId,
    });
  setCustomerStatus = (productId: string, customerId: string, status: 'active' | 'suspended') =>
    this.request<CustomerRow>(
      'PUT',
      `/products/${encodeURIComponent(productId)}/customers/${encodeURIComponent(customerId)}/status`,
      { status },
    );
  grants = (productId: string) =>
    this.request<{ grants: GrantRow[] }>('GET', `/products/${encodeURIComponent(productId)}/grants`);
  createGrant = (
    productId: string,
    body: {
      granteeCustomerTenantId: string | null;
      targetCustomerTenantId: string | null;
      includeResourceScoped: boolean;
      actions: PlatformAction[];
    },
  ) => this.request<GrantRow>('POST', `/products/${encodeURIComponent(productId)}/grants`, body);
  deleteGrant = (productId: string, grantId: string) =>
    this.request<void>('DELETE', `/products/${encodeURIComponent(productId)}/grants/${grantId}`);
  keys = (productId: string) =>
    this.request<{ keys: KeyRow[] }>('GET', `/products/${encodeURIComponent(productId)}/keys`);
  issueKey = (
    productId: string,
    body: {
      name: string;
      scopes: PlatformAction[];
      expiresInDays: number | null;
      allowedCustomerTenantIds: string[] | null;
      allowedResourceTypes: string[] | null;
    },
  ) =>
    this.request<{ key: KeyRow; plaintext: string }>('POST', `/products/${encodeURIComponent(productId)}/keys`, body);
  revokeKey = (productId: string, keyId: string) =>
    this.request<{ revoked: boolean }>('POST', `/products/${encodeURIComponent(productId)}/keys/${keyId}/revoke`);
  productUsage = (productId: string, q: { from: string; to: string; groupBy: AdminGroupBy[] }) =>
    this.request<AdminUsageSummary>(
      'GET',
      `/products/${encodeURIComponent(productId)}/usage?${new URLSearchParams({ from: q.from, to: q.to, groupBy: q.groupBy.join(',') }).toString()}`,
    );
  productAudit = (productId: string, before?: string) =>
    this.request<{ events: TenantAuditEvent[] }>(
      'GET',
      `/products/${encodeURIComponent(productId)}/audit-events?limit=100${before ? `&before=${encodeURIComponent(before)}` : ''}`,
    );

  // ---- platform -----------------------------------------------------------------------------
  overview = () => this.request<PlatformOverview>('GET', '/platform/overview');
  platformUsage = (q: { from: string; to: string; groupBy: AdminGroupBy[] }) =>
    this.request<AdminUsageSummary>(
      'GET',
      `/platform/usage?${new URLSearchParams({ from: q.from, to: q.to, groupBy: q.groupBy.join(',') }).toString()}`,
    );
  auditEvents = (q: { before?: string; actorAdminId?: string } = {}) => {
    const params = new URLSearchParams({ limit: '100' });
    if (q.before) params.set('before', q.before);
    if (q.actorAdminId) params.set('actorAdminId', q.actorAdminId);
    return this.request<{ events: AdminAuditEvent[] }>('GET', `/platform/audit-events?${params.toString()}`);
  };
  reconcile = () =>
    this.request<{ markedFailed: number; deprovisioned: number; errors: number }>(
      'POST',
      '/platform/operations/credentials-reconcile',
    );
}

// One server-sent event block ("event: <type>\ndata: <json>"); null for comments or bad JSON.
function parseEvent(block: string): { type: string; data: unknown } | null {
  let type = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length === 0) return null;
  try {
    return { type, data: JSON.parse(data.join('\n')) as unknown };
  } catch {
    return null;
  }
}
