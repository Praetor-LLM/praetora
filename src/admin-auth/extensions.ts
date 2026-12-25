import { adminErrors } from './admin-errors.js';
import { type DynamicModule, Module, Logger } from '@nestjs/common';
import { type AdminPermission } from './admin-permissions.js';
import { type ExternalIdentity } from './membership.repository.js';

export interface IdentityProvider {
  // The host checks issuer, audience, expiry and replay before returning the verified subject.
  verify(token: string, signal: AbortSignal): Promise<ExternalIdentity | undefined>;
}

export interface EntitlementProvider {
  // A veto only. The caller has already passed the membership and permission checks.
  allows(organizationId: string, permission: AdminPermission, signal: AbortSignal): Promise<boolean>;
  memberLimit?(organizationId: string, signal: AbortSignal): Promise<number>;
  customerLimit?(organizationId: string, signal: AbortSignal): Promise<number>;
  productLimit?(organizationId: string, signal: AbortSignal): Promise<number>;
}

export interface AdminExtensions {
  readonly provisioning?: 'installation' | 'host-managed';
  // Installation operators always use local MFA. The mode controls accounts with the member role.
  readonly authentication?: 'local' | 'hybrid' | 'external-only';
  readonly timeoutMs?: number;
  readonly identity?: IdentityProvider;
  readonly entitlements?: EntitlementProvider;
}

export const ADMIN_EXTENSIONS = Symbol('ADMIN_EXTENSIONS');

@Module({})
export class AdminExtensionsModule {
  static forRoot(extensions: AdminExtensions): DynamicModule {
    if (extensions.provisioning !== undefined && !['installation', 'host-managed'].includes(extensions.provisioning))
      throw new Error('Invalid provisioning mode');
    if (extensions.authentication && extensions.authentication !== 'local' && !extensions.identity)
      throw new Error('Identity provider required');
    if (
      extensions.timeoutMs !== undefined &&
      (!Number.isInteger(extensions.timeoutMs) || extensions.timeoutMs < 1 || extensions.timeoutMs > 10000)
    )
      throw new Error('Invalid extension timeout');
    return {
      module: AdminExtensionsModule,
      global: true,
      providers: [{ provide: ADMIN_EXTENSIONS, useValue: extensions }],
      exports: [ADMIN_EXTENSIONS],
    };
  }
}

export async function bounded<T>(
  kind: 'identity' | 'policy' | 'capacity',
  timeoutMs: number = 2000,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('deadline'));
        controller.abort();
      }, timeoutMs);
    });
    return await Promise.race([run(controller.signal), timeout]);
  } catch {
    Logger.warn({ kind, outcome: controller.signal.aborted ? 'timeout' : 'error' }, 'AdminExtensions');
    throw adminErrors.unavailable();
  } finally {
    clearTimeout(timer);
  }
}
