import { vi } from 'vitest';
import {
  type AdminAccount,
  AdminClient,
  type AdminPermission,
  ROLE_PERMISSIONS,
  type SessionStage,
} from '../api/admin';

// In-memory stand-in for the /v1/admin API, for console tests only. It mirrors the server's
// stage machine, step-up requirement and CSRF check closely enough to exercise the UI.

export interface FakeAdminState {
  stage: SessionStage | null;
  customers?: string[];
  role: keyof typeof ROLE_PERMISSIONS;
  stepUpFresh: boolean;
  csrfSeen: string[];
  requests: { method: string; path: string; headers: Record<string, string> }[];
}

function json(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const err = (status: number, code: string, message = code) => json(status, { error: { code, message } });

export function fakeAdmin(initial: Partial<FakeAdminState> = {}) {
  const state: FakeAdminState = {
    stage: null,
    role: 'owner',
    stepUpFresh: true,
    csrfSeen: [],
    requests: [],
    ...initial,
  };
  const account = (): AdminAccount => ({
    id: '00000000-0000-4000-8000-000000000001',
    username: 'rana',
    displayName: 'Rana Owner',
    role: state.role,
    permissions: ROLE_PERMISSIONS[state.role],
    status: 'active',
    mfaEnabled: state.stage !== 'mfa_enrollment',
    mustChangePassword: state.stage === 'password_change',
    locked: false,
    lastLoginAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
  });
  const other: AdminAccount = {
    ...account(),
    id: '00000000-0000-4000-8000-000000000002',
    username: 'nadia',
    displayName: 'Nadia',
    role: 'viewer',
    permissions: ROLE_PERMISSIONS.viewer,
  };

  // Tenant routes in a product console: only GET /v1/context is needed by these tests.
  function tenant(pathname: string, headers: Record<string, string>): Response {
    if (state.stage !== 'active' || headers['x-praetor-admin'] !== '1') return err(401, 'admin_unauthenticated');
    if (headers['Authorization'] !== undefined) return err(400, 'unexpected_authorization');
    const product = headers['x-praetor-product'];
    if (product !== 'acme-app' || (state.role === 'member' && !state.customers)) {
      return err(403, 'product_access_denied', 'You do not have access to this product console');
    }
    if (state.customers && !state.customers.includes(headers['x-customer-tenant-id'] ?? '')) {
      return err(403, 'tenant_context_denied');
    }
    if (pathname === '/v1/context') {
      return json(200, {
        apiKeyId: null,
        principal: 'console_user',
        productTenantId: product,
        customerTenantId: headers['x-customer-tenant-id'] ?? null,
        resourceScope: null,
        actorId: 'user:rana',
        scopes: ALL_SCOPES,
        environment: 'test',
      });
    }
    return err(404, 'not_found', 'Resource not found');
  }

  const fetchImpl = vi.fn<typeof fetch>((input, init) => Promise.resolve(route(input, init)));

  function route(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Response {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      'http://console.test',
    );
    const path = url.pathname.replace(/^\/v1\/admin/, '');
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    state.requests.push({ method, path, headers });
    if (!url.pathname.startsWith('/v1/admin')) return tenant(url.pathname, headers);
    if (headers['x-praetor-admin'] !== '1') return err(401, 'admin_unauthenticated');
    if (method !== 'GET' && state.stage !== null && path !== '/auth/login') {
      if (headers['x-csrf-token'] !== 'csrf-1') return err(403, 'csrf_failed');
      state.csrfSeen.push(headers['x-csrf-token']);
    }
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};

    if (path === '/auth/login') {
      if (body['password'] !== 'right-password') return err(401, 'invalid_credentials', 'Invalid username or password');
      state.stage = 'mfa';
      return json(200, { stage: 'mfa', csrfToken: 'csrf-1' });
    }
    if (state.stage === null) return err(401, 'admin_unauthenticated');
    if (path === '/auth/session') {
      return json(200, {
        stage: state.stage,
        csrfToken: 'csrf-1',
        admin: account(),
        session: { id: 's1', createdAt: '2026-11-08T00:00:00.000Z', expiresAt: '2026-11-08T12:00:00.000Z' },
        stepUpValidUntil: null,
        idleTimeoutMinutes: 30,
        recoveryCodesRemaining: state.stage === 'active' ? 10 : null,
      });
    }
    if (path === '/auth/mfa') {
      if (body['code'] !== '123456') return err(401, 'invalid_code', 'Invalid verification code');
      state.stage = 'active';
      return json(200, { stage: 'active', csrfToken: 'csrf-1' });
    }
    if (path === '/auth/step-up') {
      if (body['code'] !== '654321') return err(401, 'invalid_code', 'Invalid verification code');
      state.stepUpFresh = true;
      return json(200, { stepUpValidUntil: '2026-11-08T00:10:00.000Z' });
    }
    if (path === '/auth/logout') {
      state.stage = null;
      return json(200, { signedOut: true });
    }
    if (path === '/auth/sessions') return json(200, { sessions: [] });
    if (path === '/auth/memberships') return json(200, { memberships: [] });
    if (path === '/auth/invitations') return json(200, { invitations: [] });
    if (path === '/auth/products') {
      return json(200, {
        products:
          state.role === 'member' && !state.customers
            ? []
            : [
                {
                  productTenantId: 'acme-app',
                  status: 'active',
                  access: {
                    scopes: ALL_SCOPES,
                    allowedCustomerTenantIds: state.customers ?? null,
                    source: state.customers ? 'grant' : 'role',
                  },
                },
              ],
      });
    }
    if (state.stage !== 'active') return err(403, 'sign_in_incomplete');

    const can = (p: AdminPermission) => (ROLE_PERMISSIONS[state.role] as readonly string[]).includes(p);
    if (path === '/admins' && method === 'GET') {
      return can('admins:read') ? json(200, { admins: [account(), other] }) : err(403, 'admin_forbidden');
    }
    if (path === '/admins' && method === 'POST') {
      if (!can('admins:manage')) return err(403, 'admin_forbidden');
      if (!state.stepUpFresh) return err(403, 'step_up_required', 'Confirm with your authenticator code to continue');
      return json(201, {
        admin: { ...other, username: body['username'] },
        temporaryPassword: 'TempPassTempPassTempPass',
      });
    }
    if (path === '/platform/overview') {
      return json(200, {
        products: { total: 2, active: 2, suspended: 0, customers: 3 },
        usage: {
          last24h: { requests: 120, failed: 3, totalTokens: 50_000 },
          last7d: { requests: 900, failed: 20, totalTokens: 400_000 },
          topProducts7d: [{ productTenantId: 'acme-app', requests: 700, failed: 10, totalTokens: 300_000 }],
        },
        credentialsByStatus: { active: 3, invalid: 1 },
        jobs: { queued: 1, running: 0, oldestQueuedAgeMs: 2000 },
        admins: { total: 2, active: 2, withoutMfa: 0 },
      });
    }
    if (path === '/products')
      return json(200, {
        products: [
          {
            id: 'acme-app',
            status: 'active',
            customerCount: 1,
            activeKeyCount: 1,
            createdAt: '2026-11-01T00:00:00.000Z',
          },
        ],
      });
    if (path === '/products/acme-app') {
      return json(200, {
        id: 'acme-app',
        status: 'active',
        customerCount: 1,
        activeKeyCount: 1,
        grantCount: 0,
        credentialsByStatus: {},
      });
    }
    if (path === '/products/acme-app/customers') {
      return json(200, {
        customers: [{ id: 'customer-42', productTenantId: 'acme-app', parentCustomerTenantId: null, status: 'active' }],
      });
    }
    if (path === '/platform/audit-events') return json(200, { events: [] });
    return err(404, 'not_found', 'Resource not found');
  }

  return { state, client: new AdminClient(fetchImpl), fetchImpl };
}

const ALL_SCOPES = [
  'ai:invoke',
  'credentials:read',
  'credentials:manage',
  'models:read',
  'models:manage',
  'prompts:read',
  'prompts:manage',
  'usage:read',
  'billing:manage',
  'audit:read',
  'documents:read',
  'documents:write',
  'jobs:read',
  'jobs:manage',
  'customers:manage',
];

export function signedOutAdmin(): AdminClient {
  return fakeAdmin().client;
}
