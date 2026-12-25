import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  hotp,
  normaliseRecoveryCode,
  otpauthUri,
  totpStep,
  verifyTotp,
} from './totp.js';

// RFC 6238 appendix B test secret ("12345678901234567890", SHA-1).
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

describe('TOTP', () => {
  it('round-trips base32', () => {
    const bytes = Buffer.from([0, 1, 2, 250, 255, 7]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(RFC_SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(() => base32Decode('not base32!')).toThrow();
  });

  it('matches the RFC 6238 test vectors (last six digits)', () => {
    expect(hotp(RFC_SECRET, totpStep(new Date(59_000)))).toBe('287082');
    expect(hotp(RFC_SECRET, totpStep(new Date(1_111_111_109_000)))).toBe('081804');
    expect(hotp(RFC_SECRET, totpStep(new Date(2_000_000_000_000)))).toBe('279037');
  });

  it('accepts one step of clock drift and rejects older codes', () => {
    const now = new Date(1_700_000_000_000);
    const step = totpStep(now);
    expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step), null, now)).toBe(step);
    expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step - 1), null, now)).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step + 1), null, now)).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step - 2), null, now)).toBeUndefined();
    expect(verifyTotp(RFC_SECRET, '12345', null, now)).toBeUndefined();
    expect(verifyTotp(RFC_SECRET, 'abcdef', null, now)).toBeUndefined();
  });

  it('rejects replays of a step at or before the last accepted one', () => {
    const now = new Date(1_700_000_000_000);
    const step = totpStep(now);
    const code = hotp(RFC_SECRET, step);
    expect(verifyTotp(RFC_SECRET, code, step, now)).toBeUndefined();
    expect(verifyTotp(RFC_SECRET, code, step - 1, now)).toBe(step);
  });

  it('generates 160-bit secrets and a standard otpauth URI', () => {
    const secret = generateTotpSecret();
    expect(base32Decode(secret)).toHaveLength(20);
    const uri = new URL(otpauthUri('Praetor LLM', 'alice', secret));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.searchParams.get('secret')).toBe(secret);
    expect(uri.searchParams.get('issuer')).toBe('Praetor LLM');
    expect(uri.searchParams.get('digits')).toBe('6');
  });

  it('generates distinct recovery codes and normalises input', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    expect(normaliseRecoveryCode(` ${codes[0]!.toLowerCase()} `)).toBe(codes[0]!.replace('-', ''));
    expect(normaliseRecoveryCode('short')).toBeUndefined();
  });
});
