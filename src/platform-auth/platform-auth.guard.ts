import {
  BadRequestException,
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type FastifyRequest } from 'fastify';
import { ADMIN_ROUTE_KEY } from '../common/auth/admin-route.decorator.js';
import { DATA_PLANE_ROUTE_KEY } from '../common/auth/data-plane-route.decorator.js';
import {
  CONSOLE_DELEGATION,
  CONSOLE_PRODUCT_HEADER,
  type ConsoleDelegation,
} from '../common/auth/console-delegation.js';
import { type ApiErrorPayload } from '../common/http/api-error.js';
import { getCorrelationId } from '../common/http/correlation-id.js';
import { type PlatformAction } from '../tenancy/index.js';
import { ApiKeyAuthenticator, bearerToken } from './api-key.authenticator.js';
import { IS_PUBLIC_KEY, REQUIRED_SCOPES_KEY } from './decorators.js';
import { consoleKey } from './console-key.js';
import { attachRequestContext, type RequestPrincipal } from './request-context.js';
import { parseTenantClaims, TenantClaimsFormatError } from '../common/tenant-claims.js';
import { TenantContextRejectedError, TenantContextResolver } from './tenant-context.resolver.js';

const UNAUTHENTICATED: ApiErrorPayload = { code: 'unauthenticated', message: 'Missing or invalid platform credential' };
const CONTEXT_DENIED: ApiErrorPayload = {
  code: 'tenant_context_denied',
  message: 'Tenant context not permitted for this credential',
};
const INSUFFICIENT_SCOPE: ApiErrorPayload = { code: 'insufficient_scope', message: 'API key lacks a required scope' };

// Global guard (default deny). Order matters: authenticate before reading any tenant data, then
// validate tenant claims, then check route scopes, then attach the trusted context.
@Injectable()
export class PlatformAuthGuard implements CanActivate {
  private readonly logger = new Logger(PlatformAuthGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly authenticator: ApiKeyAuthenticator,
    private readonly resolver: TenantContextResolver,
    @Optional() @Inject(CONSOLE_DELEGATION) private readonly delegation?: ConsoleDelegation,
  ) {}

  async canActivate(execution: ExecutionContext): Promise<boolean> {
    const targets = [execution.getHandler(), execution.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, targets) === true) return true;
    // Platform administration routes authenticate administrators, never product keys (ADR 0020).
    // AdminController() binds AdminAuthGuard to every such controller.
    if (this.reflector.get<boolean | undefined>(ADMIN_ROUTE_KEY, execution.getClass()) === true) return true;
    // The data plane (ADR 0023) authenticates with its own guard, against policy snapshots.
    if (this.reflector.get<boolean | undefined>(DATA_PLANE_ROUTE_KEY, execution.getClass()) === true) return true;

    const req = execution.switchToHttp().getRequest<FastifyRequest>();
    // A console user in a product console (ADR 0021): no Authorization header, a product header
    // and a console session cookie. An Authorization header always means the API-key path, so
    // the two credential classes are never combined in one request.
    const consoleProduct = req.headers[CONSOLE_PRODUCT_HEADER];
    let key;
    let principal: RequestPrincipal | undefined;
    if (req.headers.authorization === undefined && typeof consoleProduct === 'string' && this.delegation) {
      const access = await this.delegation.authenticate(req, consoleProduct);
      key = consoleKey(access);
      principal = {
        kind: 'console_user',
        canAssignPayer: access.canAssignPayer === true,
        apiKeyId: null,
        userId: access.userId,
        username: access.username,
      };
    } else {
      key = await this.authenticator.authenticate(bearerToken(req.headers.authorization));
    }
    if (key === undefined) throw new UnauthorizedException(UNAUTHENTICATED);

    let claims;
    try {
      claims = parseTenantClaims(req.headers);
    } catch (err: unknown) {
      if (!(err instanceof TenantClaimsFormatError)) throw err;
      const payload: ApiErrorPayload = { code: 'validation_failed', message: err.message, details: err.details };
      throw new BadRequestException(payload);
    }

    let context;
    try {
      // Console users are attributed by the platform, never by a claimed actor header.
      context =
        principal === undefined
          ? await this.resolver.resolve(key, claims, getCorrelationId(req) ?? 'unknown')
          : await this.resolver.resolve(
              key,
              { ...claims, actorId: `user:${principal.kind === 'console_user' ? principal.username : ''}` },
              getCorrelationId(req) ?? 'unknown',
              key.scopes,
              principal,
            );
    } catch (err: unknown) {
      if (!(err instanceof TenantContextRejectedError)) throw err;
      this.logger.warn(
        {
          apiKeyId: principal === undefined ? key.keyId : null,
          userId: principal?.kind === 'console_user' ? principal.userId : null,
          reason: err.reason,
        },
        'Tenant context rejected',
      );
      throw new ForbiddenException(CONTEXT_DENIED);
    }

    const required = this.reflector.getAllAndOverride<PlatformAction[] | undefined>(REQUIRED_SCOPES_KEY, targets) ?? [];
    if (!required.every((scope) => context.scopes.includes(scope))) throw new ForbiddenException(INSUFFICIENT_SCOPE);

    attachRequestContext(req, context);
    return true;
  }
}
