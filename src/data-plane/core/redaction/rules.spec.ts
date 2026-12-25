import { describe, expect, it } from 'vitest';
import { detectWithRules, ibanValid, luhn, ruleCovers } from './rules.js';

// Synthetic values only: reserved test card numbers, the ISO 13616 example IBAN, documentation IP
// ranges, the ICAO 9303 specimen MRZ.
const found = (text: string, types: string[]) =>
  detectWithRules(text, types).map((s) => [s.type, text.slice(s.start, s.end)]);

describe('redaction rules (fallback)', () => {
  it('validates card numbers with Luhn and IBANs with mod 97', () => {
    expect(luhn('4111 1111 1111 1111')).toBe(true);
    expect(luhn('4111 1111 1111 1112')).toBe(false);
    expect(ibanValid('GB82 WEST 1234 5698 7654 32')).toBe(true);
    expect(ibanValid('GB82 WEST 1234 5698 7654 33')).toBe(false);
  });

  it('finds emails, cards, IBANs, IPs and URLs', () => {
    const text =
      'Mail anna.fake@example.com, card 4111-1111-1111-1111, IBAN GB82WEST12345698765432, ' +
      'from 192.0.2.17 and 2001:db8::1, see https://example.com/profile/1.';
    expect(found(text, ['EMAIL', 'PAYMENT_CARD', 'IBAN', 'IP_ADDRESS', 'URL'])).toEqual(
      expect.arrayContaining([
        ['EMAIL', 'anna.fake@example.com'],
        ['PAYMENT_CARD', '4111-1111-1111-1111'],
        ['IBAN', 'GB82WEST12345698765432'],
        ['IP_ADDRESS', '192.0.2.17'],
        ['IP_ADDRESS', '2001:db8::1'],
        ['URL', 'https://example.com/profile/1.'],
      ]),
    );
  });

  it('finds phone numbers but not dates, short numbers or invalid cards', () => {
    expect(found('Call +44 20 7946 0958 today', ['PHONE'])).toEqual([['PHONE', '+44 20 7946 0958']]);
    expect(found('Enrolled 2023-09-15, grade 88, room 101', ['PHONE'])).toEqual([]);
    expect(found('Card 4111 1111 1111 1112', ['PAYMENT_CARD'])).toEqual([]);
    expect(found('Server 999.1.1.1', ['IP_ADDRESS'])).toEqual([]);
  });

  it('finds MRZ lines (case-sensitive) and labelled document numbers', () => {
    const mrz1 = 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<';
    const mrz2 = 'L898902C36UTO7408122F1204159ZE184226B<<<<<10';
    const text = `Passport No: X1234567Q\n${mrz1}\n${mrz2}\nStudent ID: 2023-55871\nCard holder: none`;
    expect(found(text, ['PASSPORT_MRZ', 'DOCUMENT_NUMBER'])).toEqual(
      expect.arrayContaining([
        ['PASSPORT_MRZ', mrz1],
        ['PASSPORT_MRZ', mrz2],
        ['DOCUMENT_NUMBER', 'X1234567Q'],
        ['DOCUMENT_NUMBER', '2023-55871'],
      ]),
    );
    expect(found(mrz1.toLowerCase(), ['PASSPORT_MRZ'])).toEqual([]);
  });

  it('runs only the requested types and covers no NER types', () => {
    expect(found('anna.fake@example.com 192.0.2.17', ['EMAIL'])).toEqual([['EMAIL', 'anna.fake@example.com']]);
    expect(ruleCovers('PERSON')).toBe(false);
    expect(ruleCovers('LOCATION')).toBe(false);
    expect(ruleCovers('EMAIL')).toBe(true);
    expect(detectWithRules('Maria Fakename', ['PERSON'])).toEqual([]);
  });

  it('stays fast on adversarial input', () => {
    const t0 = performance.now();
    detectWithRules(`${'a.'.repeat(20_000)}@${'1 '.repeat(20_000)}${'<'.repeat(20_000)}`, [
      'EMAIL',
      'PHONE',
      'PAYMENT_CARD',
      'IBAN',
      'IP_ADDRESS',
      'URL',
      'PASSPORT_MRZ',
      'DOCUMENT_NUMBER',
    ]);
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});
