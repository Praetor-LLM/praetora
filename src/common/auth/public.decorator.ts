import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'platform-auth:public';

// Every route requires a platform API key by default (PlatformAuthGuard). Opt out only for
// endpoints that expose no tenant data, such as health probes. Lives in common/ so low-level
// modules (health) can use it without depending on platform-auth.
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);
