import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import { type PlatformAction } from '../tenancy/index.js';
import { getRequestContext, type RequestContext } from './request-context.js';

export { IS_PUBLIC_KEY, Public } from '../common/auth/public.decorator.js';
export const REQUIRED_SCOPES_KEY = 'platform-auth:required-scopes';

// Route-level scope check. Record-level checks (ownership, hierarchy) use AuthorizationService.
export const RequireScopes = (...scopes: PlatformAction[]): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRED_SCOPES_KEY, scopes);

// Injects the trusted RequestContext built by PlatformAuthGuard.
export const Ctx = createParamDecorator((_data: unknown, host: ExecutionContext): RequestContext => {
  const context = getRequestContext(host.switchToHttp().getRequest<object>());
  if (context === undefined) {
    throw new Error('RequestContext is missing: the route is @Public() or PlatformAuthGuard did not run');
  }
  return context;
});
