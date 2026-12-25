import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { bearerToken, parseApiKey, secretMatches } from '../common/api-key-format.js';

export { bearerToken };
import { isUsable, PRODUCT_API_KEY_STORE, type ProductApiKeyStore, type StoredApiKey } from './api-key-store.js';

const UNKNOWN_KEY_HASH = '0'.repeat(64);

// Authenticates the consuming product from its platform API key. Returns undefined for every
// failure (missing, malformed, wrong environment, unknown, wrong secret, revoked, expired) so the
// caller can respond identically and leak nothing about which check failed.
@Injectable()
export class ApiKeyAuthenticator {
  constructor(
    @Inject(PRODUCT_API_KEY_STORE) private readonly store: ProductApiKeyStore,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async authenticate(rawKey: string | undefined, now: Date = new Date()): Promise<StoredApiKey | undefined> {
    if (rawKey === undefined) return undefined;
    const parsed = parseApiKey(rawKey);
    if (parsed === undefined || parsed.environment !== this.config.platformEnvironment) return undefined;
    const stored = await this.store.findByKeyId(parsed.keyId);
    // Hash comparison runs even for unknown keys so timing does not reveal valid key IDs.
    const matches = secretMatches(parsed.secret, stored?.secretHash ?? UNKNOWN_KEY_HASH);
    return stored !== undefined && matches && isUsable(stored, now) ? stored : undefined;
  }
}
