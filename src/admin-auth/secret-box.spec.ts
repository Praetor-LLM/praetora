import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Secret } from '../config/index.js';
import { SecretBox } from './secret-box.js';

const key = () => new Secret(randomBytes(32).toString('base64'));

describe('SecretBox', () => {
  it('round-trips and never contains the plaintext', () => {
    const box = new SecretBox(key());
    const sealed = box.seal('JBSWY3DPEHPK3PXP', 'admin-1');
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(box.open(sealed, 'admin-1')).toBe('JBSWY3DPEHPK3PXP');
    expect(box.seal('same', 'a')).not.toBe(box.seal('same', 'a'));
  });

  it('refuses another record, another key or a tampered value', () => {
    const k = key();
    const box = new SecretBox(k);
    const sealed = box.seal('JBSWY3DPEHPK3PXP', 'admin-1');
    expect(() => box.open(sealed, 'admin-2')).toThrow();
    expect(() => new SecretBox(key()).open(sealed, 'admin-1')).toThrow();
    const parts = sealed.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => box.open(parts.join('.'), 'admin-1')).toThrow();
    expect(() => box.open('v2.a.b.c', 'admin-1')).toThrow();
  });

  it('requires a 32-byte key', () => {
    expect(() => new SecretBox(new Secret(randomBytes(16).toString('base64')))).toThrow();
  });
});
