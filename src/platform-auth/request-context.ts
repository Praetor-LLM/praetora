import { type AccessContext } from '../tenancy/index.js';

// The trusted context for one request (or one job execution). Built only by platform-auth after
// authenticating the consuming product and validating its tenant claims; immutable afterwards.
// Pass it explicitly to services that touch tenant data.
export interface RequestContext extends AccessContext {
  readonly correlationId: string;
  readonly environment: string;
  // Who authenticated: a consuming product's API key, or a console user who opened the product
  // console (ADR 0021). Never a provider credential.
  readonly principal: RequestPrincipal;
  // End-user reference asserted by the product, for attribution only. Not proof of identity and
  // never used for authorization decisions.
  readonly actorId: string | null;
}

export type RequestPrincipal =
  | { readonly kind: 'product_api_key'; readonly apiKeyId: string }
  // A console user acting in the product console. apiKeyId is always null; the user ID is the
  // trusted identity and actorId is set to "user:<username>" by the platform.
  | {
      readonly kind: 'console_user';
      readonly apiKeyId: null;
      readonly canAssignPayer?: boolean;
      readonly userId: string;
      readonly username: string;
    };

// Requests are not mutated with ad-hoc properties; the guard registers the context here.
const contexts = new WeakMap<object, RequestContext>();

export function attachRequestContext(req: object, context: RequestContext): void {
  contexts.set(req, context);
}

export function getRequestContext(req: object): RequestContext | undefined {
  return contexts.get(req);
}
