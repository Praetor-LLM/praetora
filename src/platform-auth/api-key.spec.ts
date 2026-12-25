import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { generateApiKey, hashSecret, parseApiKey, secretMatches } from '../common/api-key-format.js';
import { ApiKeyAuthenticator, bearerToken } from './api-key.authenticator.js';
import { InMemoryProductApiKeyStore, type StoredApiKey } from './api-key-store.js';

describe('API key format', () => {
  it('generates keys that parse back and verify against the stored hash only', () => {
    const issued = generateApiKey('local');
    expect(issued.plaintext).toMatch(/^prt_local_[0-9a-f]{24}_[0-9a-f]{64}$/);
    const parsed = parseApiKey(issued.plaintext);
    expect(parsed).toMatchObject({ environment: 'local', keyId: issued.keyId });
    expect(issued.secretHash).toBe(hashSecret(parsed!.secret));
    expect(issued.secretHash).not.toContain(parsed!.secret);
    expect(secretMatches(parsed!.secret, issued.secretHash)).toBe(true);
    expect(secretMatches('0'.repeat(64), issued.secretHash)).toBe(false);
  });

  it('generates unique keys', () => {
    expect(generateApiKey('local').plaintext).not.toBe(generateApiKey('local').plaintext);
  });

  it.each([
    '',
    'prt_local_abc_def',
    `xyz_local_${'a'.repeat(24)}_${'b'.repeat(64)}`,
    `prt_LOCAL_${'a'.repeat(24)}_${'b'.repeat(64)}`,
  ])('rejects malformed key %#', (raw) => {
    expect(parseApiKey(raw)).toBeUndefined();
  });

  it('never matches a corrupt stored hash', () => {
    expect(secretMatches('a'.repeat(64), 'not-a-hash')).toBe(false);
  });

  it('extracts bearer tokens', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer   abc ')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeUndefined();
    expect(bearerToken(undefined)).toBeUndefined();
    expect(bearerToken(['Bearer a', 'Bearer b'])).toBeUndefined();
  });
});

describe('ApiKeyAuthenticator', () => {
  const config = loadConfig({ NODE_ENV: 'test', PLATFORM_ENVIRONMENT: 'dev' });
  const setup = (over: Partial<StoredApiKey> = {}) => {
    const issued = generateApiKey('dev');
    const store = new InMemoryProductApiKeyStore();
    const record: StoredApiKey = {
      keyId: issued.keyId,
      productTenantId: 'p1',
      secretHash: issued.secretHash,
      scopes: ['ai:invoke'],
      status: 'active',
      expiresAt: null,
      allowedCustomerTenantIds: null,
      allowedResourceTypes: null,
      ...over,
    };
    store.replace([record]);
    return { auth: new ApiKeyAuthenticator(store, config), plaintext: issued.plaintext, record };
  };

  it('authenticates a valid, active key', async () => {
    const { auth, plaintext, record } = setup();
    await expect(auth.authenticate(plaintext)).resolves.toBe(record);
  });

  it('rejects missing, other-environment, revoked and expired keys', async () => {
    const { auth } = setup();
    await expect(auth.authenticate(undefined)).resolves.toBeUndefined();
    await expect(auth.authenticate(generateApiKey('prod').plaintext)).resolves.toBeUndefined();
    const revoked = setup({ status: 'revoked' });
    await expect(revoked.auth.authenticate(revoked.plaintext)).resolves.toBeUndefined();
    const expired = setup({ expiresAt: new Date('2026-01-01T00:00:00Z') });
    await expect(
      expired.auth.authenticate(expired.plaintext, new Date('2026-06-01T00:00:00Z')),
    ).resolves.toBeUndefined();
    await expect(expired.auth.authenticate(expired.plaintext, new Date('2025-06-01T00:00:00Z'))).resolves.toBeDefined();
  });

  it('rejects the right key ID with the wrong secret', async () => {
    const { auth, plaintext } = setup();
    await expect(
      auth.authenticate(`${plaintext.slice(0, -1)}${plaintext.endsWith('0') ? '1' : '0'}`),
    ).resolves.toBeUndefined();
  });
});
