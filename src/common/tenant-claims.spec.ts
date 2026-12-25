import { describe, expect, it } from 'vitest';
import { parseTenantClaims, TenantClaimsFormatError } from './tenant-claims.js';

describe('parseTenantClaims', () => {
  it('returns nulls when no claims are sent', () => {
    expect(parseTenantClaims({})).toEqual({ customerTenantId: null, resourceScope: null, actorId: null });
  });

  it('parses all claims', () => {
    expect(
      parseTenantClaims({
        'x-customer-tenant-id': 'cust-1',
        'x-resource-type': 'collection',
        'x-resource-id': 'c:42',
        'x-actor-id': 'user_7',
      }),
    ).toEqual({ customerTenantId: 'cust-1', resourceScope: { type: 'collection', id: 'c:42' }, actorId: 'user_7' });
  });

  it('reports every invalid header by name without values', () => {
    let error: unknown;
    try {
      parseTenantClaims({
        'x-customer-tenant-id': 'has space',
        'x-resource-type': 'Collection',
        'x-resource-id': 'ok',
        'x-actor-id': ['a', 'b'],
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(TenantClaimsFormatError);
    const details = (error as TenantClaimsFormatError).details;
    expect(details.map((d) => d.path)).toEqual(['x-customer-tenant-id', 'x-resource-type', 'x-actor-id']);
    expect(JSON.stringify(details)).not.toContain('has space');
  });

  it('requires resource type and id together', () => {
    expect(() => parseTenantClaims({ 'x-resource-type': 'collection' })).toThrow(TenantClaimsFormatError);
    expect(() => parseTenantClaims({ 'x-resource-id': 'c1' })).toThrow(TenantClaimsFormatError);
  });
});
