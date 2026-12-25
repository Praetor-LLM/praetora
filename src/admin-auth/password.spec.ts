import { describe, expect, it } from 'vitest';
import { hashPassword, passwordProblem, temporaryPassword, verifyPassword } from './password.js';

describe('admin passwords', () => {
  it('hashes with a salt and verifies', async () => {
    const a = await hashPassword('correct horse battery staple');
    const b = await hashPassword('correct horse battery staple');
    expect(a).toMatch(/^scrypt\$15\$8\$1\$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('correct horse');
    expect(await verifyPassword('correct horse battery staple', a)).toBe(true);
    expect(await verifyPassword('correct horse battery stapl', a)).toBe(false);
  });

  it('never matches a malformed hash', async () => {
    expect(await verifyPassword('anything', 'plaintext')).toBe(false);
    expect(await verifyPassword('anything', 'scrypt$15$8$1$short$short')).toBe(false);
  });

  it('applies a length-first policy without echoing the password', () => {
    expect(passwordProblem('short', 'alice')).toMatch(/at least 12/);
    expect(passwordProblem('x'.repeat(129), 'alice')).toMatch(/at most 128/);
    expect(passwordProblem('my-alice-password', 'alice')).toMatch(/username/);
    expect(passwordProblem('Password1234', 'alice')).toMatch(/common/);
    expect(passwordProblem('aaaaaabbbbbb', 'alice')).toMatch(/repetitive/);
    expect(passwordProblem('a fine long passphrase', 'alice')).toBeUndefined();
    expect(passwordProblem('secret-value-123', 'alice') ?? '').not.toContain('secret-value');
  });

  it('generates strong one-time passwords', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const p = temporaryPassword();
      expect(p).toMatch(/^[A-HJ-NP-Za-km-z2-9]{24}$/);
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });
});
