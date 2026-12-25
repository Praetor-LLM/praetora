import { type FastifyRequest } from 'fastify';

// Port between platform-auth (tenant routes) and admin-auth (console users), ADR 0021. A signed-in
// console user can open a product console: tenant routes then run in that product's context with
// the user's console access instead of an API key. Lives in common/ so neither module imports
// the other's internals.

export const CONSOLE_DELEGATION = Symbol('CONSOLE_DELEGATION');

// Header naming the product a console request acts on. Only honoured for a valid console session.
export const CONSOLE_PRODUCT_HEADER = 'x-praetor-product';

export interface ConsoleAccess {
  readonly canAssignPayer?: boolean;
  readonly userId: string;
  readonly username: string;
  readonly productTenantId: string;
  // Platform actions (product API scopes) this user holds in the product.
  readonly scopes: readonly string[];
  // null: any customer of the product.
  readonly allowedCustomerTenantIds: readonly string[] | null;
}

export interface ConsoleDelegation {
  // Authenticates a console request (session cookie, client header, anti-CSRF token on changes)
  // and returns the user's access to the product. Throws 401/403 HTTP errors otherwise.
  authenticate(req: FastifyRequest, productTenantId: string): Promise<ConsoleAccess>;
  // The user's current access, for re-validating background jobs. undefined: no access any more.
  currentAccess(userId: string, productTenantId: string, customerId: string | null): Promise<ConsoleAccess | undefined>;
}
