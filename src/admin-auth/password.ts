import { randomBytes, scrypt as scryptCallback, type ScryptOptions, timingSafeEqual } from 'node:crypto';

// Password hashing for platform administrators (ADR 0020): scrypt from node:crypto, no extra
// dependency. Stored as "scrypt$<log2N>$<r>$<p>$<salt b64>$<hash b64>" so parameters can be
// raised later without breaking existing hashes.

const LOG2N = 15; // N = 32768: about 32 MiB and ~100 ms per hash on current server CPUs.
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const MAX_MEMORY = 128 * 1024 * 1024;

function scrypt(password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password.normalize('NFKC'), salt, KEY_LENGTH, options, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, { N: 2 ** LOG2N, r: R, p: P, maxmem: MAX_MEMORY });
  return ['scrypt', LOG2N, R, P, salt.toString('base64'), key.toString('base64')].join('$');
}

const HASH_FORMAT = /^scrypt\$(1[4-9]|20)\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9+/=]{16,64})\$([A-Za-z0-9+/=]{40,64})$/;

// Constant-time comparison. Malformed hashes never match.
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const m = HASH_FORMAT.exec(stored);
  if (m === null) return false;
  const expected = Buffer.from(m[5]!, 'base64');
  const key = await scrypt(password, Buffer.from(m[4]!, 'base64'), {
    N: 2 ** Number(m[1]),
    r: Number(m[2]),
    p: Number(m[3]),
    maxmem: MAX_MEMORY,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// A real hash of a random password: used when the username does not exist, so a failed sign-in
// costs the same time whether or not the account exists.
let dummy: Promise<string> | undefined;
export function dummyPasswordHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(24).toString('base64'));
  return dummy;
}

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

const COMMON = new Set([
  'password1234',
  'password12345',
  'passw0rd1234',
  'qwertyuiop12',
  '123456789012',
  'administrator',
  'letmein12345',
  'welcome12345',
  'changeme1234',
  'iloveyou1234',
  'praetoradmin',
  'praetoradmin1',
]);

// NIST SP 800-63B style: length over composition rules. Returns a reason, never the value.
export function passwordProblem(password: string, username: string): string | undefined {
  if (password.length < PASSWORD_MIN) return `must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `must be at most ${PASSWORD_MAX} characters`;
  const lower = password.toLowerCase();
  if (lower.includes(username.toLowerCase())) return 'must not contain the username';
  if (COMMON.has(lower)) return 'is too common';
  if (new Set(password).size < 5) return 'is too repetitive';
  return undefined;
}

// Temporary passwords for new or reset accounts: 24 characters from an unambiguous alphabet
// (about 137 bits). Shown once; the account must change it at first sign-in.
const TEMP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export function temporaryPassword(): string {
  const out: string[] = [];
  while (out.length < 24) {
    for (const byte of randomBytes(32)) {
      // Rejection sampling keeps the distribution uniform.
      if (byte < TEMP_ALPHABET.length * 4 && out.length < 24) out.push(TEMP_ALPHABET[byte % TEMP_ALPHABET.length]!);
    }
  }
  return out.join('');
}
