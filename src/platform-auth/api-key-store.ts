import { Injectable } from '@nestjs/common';
import { type PlatformAction } from '../tenancy/index.js';

// A consuming product's credential toward the platform. Holds no provider or gateway secrets.
export interface StoredApiKey {
  readonly keyId: string;
  readonly productTenantId: string;
  readonly secretHash: string;
  readonly scopes: readonly PlatformAction[];
  readonly status: 'active' | 'revoked';
  readonly expiresAt: Date | null;
  // Customer tenants this key may act for: null = any customer of its product, [] = none.
  readonly allowedCustomerTenantIds: readonly string[] | null;
  // Resource types this key may scope requests to: null = any, [] = none.
  readonly allowedResourceTypes: readonly string[] | null;
}

export interface ProductApiKeyStore {
  findByKeyId(keyId: string): Promise<StoredApiKey | undefined>;
}

export const PRODUCT_API_KEY_STORE = Symbol('PRODUCT_API_KEY_STORE');

// In-memory fake for unit tests. The application binds PostgresProductApiKeyStore.
@Injectable()
export class InMemoryProductApiKeyStore implements ProductApiKeyStore {
  private keys = new Map<string, StoredApiKey>();

  replace(keys: readonly StoredApiKey[]): void {
    this.keys = new Map(keys.map((k) => [k.keyId, k]));
  }

  findByKeyId(keyId: string): Promise<StoredApiKey | undefined> {
    return Promise.resolve(this.keys.get(keyId));
  }
}

export function isUsable(key: StoredApiKey, now: Date): boolean {
  return key.status === 'active' && (key.expiresAt === null || key.expiresAt.getTime() > now.getTime());
}
