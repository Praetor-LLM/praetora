// Platform API key format and hashing (ADR 0003, ADR 0023). Language-neutral: SHA-256 hex of the
// secret, compared in constant time. Shared by the control plane (issuance) and the data plane
// (verification), so neither imports the other.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Platform API key format (ADR 0003): prt_<environment>_<keyId>_<secret>
//   environment: the PLATFORM_ENVIRONMENT the key was issued for (a dev key never works in prod)
//   keyId:       24 hex chars, public identifier used for lookup and logs
//   secret:      64 hex chars (256 bits), shown once at issuance, stored only as a SHA-256 hash
// A fast hash is appropriate because the secret is random and high-entropy (not a password).
export const API_KEY_PATTERN = /^prt_([a-z0-9-]{1,32})_([0-9a-f]{24})_([0-9a-f]{64})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface ParsedApiKey {
  readonly environment: string;
  readonly keyId: string;
  readonly secret: string;
}

export function parseApiKey(raw: string): ParsedApiKey | undefined {
  const match = API_KEY_PATTERN.exec(raw);
  if (!match) return undefined;
  const [, environment, keyId, secret] = match as unknown as [string, string, string, string];
  return { environment, keyId, secret };
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

// Constant-time comparison of a presented secret with a stored hash.
export function secretMatches(secret: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashSecret(secret), 'hex');
  const expected = Buffer.from(SHA256_HEX.test(expectedHash) ? expectedHash : '0'.repeat(64), 'hex');
  return timingSafeEqual(actual, expected) && SHA256_HEX.test(expectedHash);
}

export interface IssuedApiKey {
  // Returned to the caller exactly once; never stored or logged.
  readonly plaintext: string;
  readonly keyId: string;
  readonly secretHash: string;
}

export function generateApiKey(environment: string): IssuedApiKey {
  if (!/^[a-z0-9-]{1,32}$/.test(environment)) throw new Error('Invalid environment for API key');
  const keyId = randomBytes(12).toString('hex');
  const secret = randomBytes(32).toString('hex');
  return { plaintext: `prt_${environment}_${keyId}_${secret}`, keyId, secretHash: hashSecret(secret) };
}

// Extracts the token from `Authorization: Bearer <token>`.
export function bearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}
