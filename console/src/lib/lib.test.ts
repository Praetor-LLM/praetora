import { describe, expect, it } from 'vitest';
import { PLATFORM_ACTIONS } from '../api/types';
import { can, deriveRole, ROLE_PRESETS } from './roles';

describe('roles', () => {
  it('derives a role label from scopes and level', () => {
    expect(deriveRole({ scopes: PLATFORM_ACTIONS, customerTenantId: null }).id).toBe('product-admin');
    expect(deriveRole({ scopes: PLATFORM_ACTIONS, customerTenantId: 'acme' }).id).toBe('customer-admin');
    expect(deriveRole({ scopes: ROLE_PRESETS.developer, customerTenantId: null }).id).toBe('developer');
    expect(deriveRole({ scopes: ROLE_PRESETS['finance-audit'], customerTenantId: null }).id).toBe('finance-audit');
    expect(deriveRole({ scopes: ROLE_PRESETS['read-only'], customerTenantId: null }).id).toBe('read-only');
    expect(deriveRole({ scopes: ['models:read', 'jobs:read'], customerTenantId: null }).id).toBe('read-only');
    expect(deriveRole({ scopes: ['ai:invoke'], customerTenantId: null }).id).toBe('custom');
  });

  it('checks every needed scope', () => {
    expect(can(['ai:invoke', 'documents:read'], 'ai:invoke', 'documents:read')).toBe(true);
    expect(can(['ai:invoke'], 'ai:invoke', 'documents:read')).toBe(false);
    expect(can(undefined, 'ai:invoke')).toBe(false);
  });
});
