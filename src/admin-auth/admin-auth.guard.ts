import {
  applyDecorators,
  type CanActivate,
  Controller,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Optional,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { TenancyRepository, INSTALLATION_SCOPE, organizationScope } from '../tenancy/index.js';
import { ID_PATTERN } from '../common/tenancy-primitives.js';
import { bounded, ADMIN_EXTENSIONS, type AdminExtensions } from './extensions.js';
import { Reflector } from '@nestjs/core';
import { type FastifyRequest } from 'fastify';
import { AdminRouteMarker } from '../common/auth/admin-route.decorator.js';
import { getCorrelationId } from '../common/http/correlation-id.js';
import { type AdminPermission, hasAll } from './admin-permissions.js';
import { AdminAuthService, type AdminPrincipal, type ClientInfo } from './admin-auth.service.js';
import { readCookie, sessionCookieName } from './admin-cookies.js';
import { adminErrors } from './admin-errors.js';
import { type SessionStage } from './admin.repository.js';
import { MembershipRepository } from './membership.repository.js';

const ORGANIZATION_ROUTE = 'admin-auth:organization';
export const OrganizationRoute = (): ClassDecorator => SetMetadata(ORGANIZATION_ROUTE, true);
const ORGANIZATION_READ: AdminPermission[] = [
  'tenants:read',
  'grants:read',
  'keys:read',
  'monitoring:read',
  'audit:read',
];
const ORGANIZATION_MANAGE: AdminPermission[] = [...ORGANIZATION_READ, 'tenants:manage', 'grants:manage', 'keys:manage'];

const PUBLIC_KEY = 'admin-auth:public';
const STAGES_KEY = 'admin-auth:stages';
const PERMISSIONS_KEY = 'admin-auth:permissions';
const STEP_UP_KEY = 'admin-auth:step-up';

// Every admin request must carry this header. Browsers do not let another site send a custom
// header without a CORS preflight, which this API never grants, so it blocks cross-site
// requests, including to the sign-in endpoint (login CSRF).
export const ADMIN_CLIENT_HEADER = 'x-praetor-admin';
export const CSRF_HEADER = 'x-csrf-token';

const PRINCIPAL = Symbol('adminPrincipal');
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// A controller of the administration API, under /v1/admin/<path>. Binds AdminAuthGuard and
// excludes the routes from PlatformAuthGuard; the two cannot be separated.
export const AdminController = (path: string): ClassDecorator =>
  applyDecorators(Controller(`admin/${path}`), AdminRouteMarker(), UseGuards(AdminAuthGuard));

// Reachable without a session (sign-in only). Still needs the client header and is throttled.
export const AdminPublic = (): MethodDecorator => SetMetadata(PUBLIC_KEY, true);
// Session stages allowed for a handler. Default: a fully signed-in ("active") session.
export const AdminStages = (...stages: SessionStage[]): MethodDecorator => SetMetadata(STAGES_KEY, stages);
export const RequireAdmin = (...permissions: AdminPermission[]): MethodDecorator & ClassDecorator =>
  SetMetadata(PERMISSIONS_KEY, permissions);
// Sensitive actions: the session must have passed a second-factor check within the step-up window.
export const RequireStepUp = (): MethodDecorator => SetMetadata(STEP_UP_KEY, true);

export const AdminCtx = createParamDecorator((_data: unknown, host: ExecutionContext): AdminPrincipal => {
  const principal = (host.switchToHttp().getRequest<FastifyRequest>() as unknown as Record<symbol, AdminPrincipal>)[
    PRINCIPAL
  ];
  if (principal === undefined) throw new Error('Admin principal missing: AdminAuthGuard did not run');
  return principal;
});

export const Client = createParamDecorator((_data: unknown, host: ExecutionContext): ClientInfo =>
  clientInfo(host.switchToHttp().getRequest<FastifyRequest>()),
);

export function clientInfo(req: FastifyRequest): ClientInfo {
  const ua = req.headers['user-agent'];
  return {
    // req.ip honours TRUST_PROXY_HOPS (createHttpAdapter).
    ip: typeof req.ip === 'string' ? req.ip.slice(0, 64) : null,
    userAgent: typeof ua === 'string' ? ua.slice(0, 200) : null,
    correlationId: getCorrelationId(req) ?? 'unknown',
  };
}

// Authenticates platform administrators by session cookie (never by Authorization header), then
// enforces the sign-in stage, anti-CSRF token, permissions and step-up freshness, in that order.
@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AdminAuthService,
    private readonly memberships: MembershipRepository,
    private readonly tenancy: TenancyRepository,
    @Optional() @Inject(ADMIN_EXTENSIONS) private readonly extensions?: AdminExtensions,
  ) {}

  async canActivate(execution: ExecutionContext): Promise<boolean> {
    const req = execution.switchToHttp().getRequest<FastifyRequest>();
    const handler = execution.getHandler();
    const targets = [handler, execution.getClass()];
    if (req.headers[ADMIN_CLIENT_HEADER] !== '1') throw adminErrors.unauthenticated();
    if (this.reflector.get<boolean | undefined>(PUBLIC_KEY, handler) === true) return true;

    const principal = await this.auth.resolve(readCookie(req, sessionCookieName(this.auth.settings)));
    if (principal === undefined) throw adminErrors.unauthenticated();

    const stages = this.reflector.get<SessionStage[] | undefined>(STAGES_KEY, handler) ?? ['active'];
    if (!stages.includes(principal.session.stage)) throw adminErrors.wrongStage();

    if (!SAFE_METHODS.has(req.method)) {
      const presented = req.headers[CSRF_HEADER];
      if (!this.auth.csrfMatches(principal.tokenHash, typeof presented === 'string' ? presented : undefined)) {
        throw adminErrors.csrf();
      }
    }

    const needed = this.reflector.getAllAndOverride<AdminPermission[] | undefined>(PERMISSIONS_KEY, targets) ?? [];
    const organizationId = req.headers['x-praetor-organization'];
    if (organizationId !== undefined) {
      if (
        this.reflector.get<boolean>(ORGANIZATION_ROUTE, execution.getClass()) !== true ||
        typeof organizationId !== 'string' ||
        !ID_PATTERN.test(organizationId) ||
        needed.length === 0
      )
        throw adminErrors.forbidden();
      const role = await this.memberships.role(principal.admin.id, organizationId);
      if (
        !role ||
        !(await this.tenancy.organizationActive(organizationId)) ||
        !hasAll(role === 'admin' || role === 'owner' ? ORGANIZATION_MANAGE : ORGANIZATION_READ, needed)
      )
        throw adminErrors.forbidden();
    } else if (!hasAll(principal.admin.permissions, needed)) throw adminErrors.forbidden();
    if (this.reflector.get<boolean | undefined>(STEP_UP_KEY, handler) === true && !this.auth.stepUpFresh(principal)) {
      throw adminErrors.stepUp();
    }

    if (organizationId !== undefined) {
      const policy = this.extensions?.entitlements;
      if (policy) {
        for (const permission of needed) {
          let allowed;
          try {
            allowed = await bounded('policy', this.extensions?.timeoutMs, (s) =>
              policy.allows(organizationId, permission, s),
            );
          } catch (error) {
            await this.auth.audit(principal.admin, clientInfo(req), 'admin.policy_unavailable', 'failure', {
              permission,
              organization_id: organizationId,
            });
            throw error;
          }
          if (allowed !== true) {
            await this.auth.audit(principal.admin, clientInfo(req), 'admin.policy_denied', 'denied', {
              permission,
              organization_id: organizationId,
            });
            throw adminErrors.forbidden();
          }
        }
      }
    }
    (req as unknown as Record<symbol, AdminPrincipal>)[PRINCIPAL] = {
      ...principal,
      authority: organizationId === undefined ? INSTALLATION_SCOPE : organizationScope(organizationId),
    };
    return true;
  }
}
