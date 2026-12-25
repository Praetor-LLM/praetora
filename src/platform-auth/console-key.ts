import { type ConsoleAccess } from '../common/auth/console-delegation.js';
import { isPlatformAction } from '../tenancy/index.js';
import { type StoredApiKey } from './api-key-store.js';

// A console user's access to a product, in the shape TenantContextResolver checks: the product,
// the scopes and the customer allowance. Not a credential and never stored (ADR 0021).
export function consoleKey(access: ConsoleAccess): StoredApiKey {
  return {
    keyId: 'console-user',
    productTenantId: access.productTenantId,
    secretHash: '',
    scopes: access.scopes.filter(isPlatformAction),
    status: 'active',
    expiresAt: null,
    allowedCustomerTenantIds: access.allowedCustomerTenantIds,
    allowedResourceTypes: null,
  };
}
