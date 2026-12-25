import { Injectable } from '@nestjs/common';
import { ApiKeyRepository } from './api-key.repository.js';
import { type ProductApiKeyStore, type StoredApiKey } from './api-key-store.js';

// ProductApiKeyStore backed by PostgreSQL (platform_api_keys).
@Injectable()
export class PostgresProductApiKeyStore implements ProductApiKeyStore {
  constructor(private readonly repository: ApiKeyRepository) {}

  findByKeyId(keyId: string): Promise<StoredApiKey | undefined> {
    return this.repository.findByKeyId(keyId);
  }
}
