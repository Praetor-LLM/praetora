import { SetMetadata } from '@nestjs/common';

export const ADMIN_ROUTE_KEY = 'admin-auth:route';

// Marks a controller as part of the platform administration API (ADR 0020). PlatformAuthGuard
// (product API keys) does not apply to these routes; AdminAuthGuard, bound by the same
// AdminController() decorator, does. Lives in common/ so platform-auth need not depend on
// admin-auth.
export const AdminRouteMarker = (): ClassDecorator => SetMetadata(ADMIN_ROUTE_KEY, true);
