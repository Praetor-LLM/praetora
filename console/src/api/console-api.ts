import { type AdminClient } from './admin';
import { type Api, type HttpMethod, type TenantClaims } from './client';

// The product console's transport (ADR 0021): tenant routes in one product's context,
// authenticated by the signed-in user's session. The console holds no API key.
export class ConsoleApi implements Api {
  readonly mode = 'live' as const;

  constructor(
    private readonly admin: AdminClient,
    readonly productId: string,
    readonly claims: TenantClaims = {},
  ) {}

  withClaims(claims: TenantClaims): Api {
    return new ConsoleApi(this.admin, this.productId, claims);
  }

  request<T>(method: HttpMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return this.admin.tenantRequest<T>(this.productId, this.claims, method, path, body, signal);
  }

  stream(path: string, body: unknown, onEvent: (type: string, data: unknown) => void, signal?: AbortSignal) {
    return this.admin.tenantStream(this.productId, this.claims, path, body, onEvent, signal);
  }

  toJSON(): Record<string, unknown> {
    return { productId: this.productId, claims: this.claims };
  }
}
