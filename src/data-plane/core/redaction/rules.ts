import { type RedactionEntityType } from '../../../ai/contracts/index.js';

// In-process fallback detectors (ADR 0029): used only when the detector service is unavailable
// and every requested type is in RULE_ENTITY_TYPES. Patterns avoid nested quantifiers, and input
// is bounded by the capability's size limit before they run.

export interface DetectedSpan {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly score: number;
}

type Rule = (text: string) => DetectedSpan[];

function matches(
  text: string,
  pattern: RegExp,
  type: RedactionEntityType,
  accept: (value: string) => boolean = () => true,
): DetectedSpan[] {
  const spans: DetectedSpan[] = [];
  for (const m of text.matchAll(pattern)) {
    if (accept(m[0])) spans.push({ type, start: m.index, end: m.index + m[0].length, score: 1 });
  }
  return spans;
}

const digits = (s: string) => s.replace(/\D/g, '');

export function luhn(value: string): boolean {
  const d = digits(value);
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

// ISO 13616 check: move the first four characters to the end, letters to numbers, mod 97 = 1.
export function ibanValid(value: string): boolean {
  const s = value.replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const n = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const c of n) remainder = (remainder * 10 + Number(c)) % 97;
  }
  return remainder === 1;
}

const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g;
const PHONE = /(?<![\w+])\+?(?:\(\d{1,4}\)[ .-]?)?\d{1,4}(?:[ .-]?\d{1,4}){2,6}(?![\w])/g;
const ISO_DATE = /^\d{4}[-./]\d{1,2}[-./]\d{1,2}$|^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/;
const CARD = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
const IBAN = /\b[A-Za-z]{2}\d{2}(?: ?[A-Za-z0-9]){11,30}\b/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const IPV6 = /(?<![\w:])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![\w:])/g;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>"'()]{2,2048}/g;
// ICAO 9303 MRZ lines (TD1 30, TD2 36, TD3 44 characters) with at least one filler.
const MRZ = /(?<![A-Z0-9<])(?=[A-Z0-9<]{0,43}<)(?:[A-Z0-9<]{44}|[A-Z0-9<]{36}|[A-Z0-9<]{30})(?![A-Z0-9<])/g;
// A number after a document label. Only the value group is masked.
const LABELLED =
  /\b(?:passport|pasaporte|passeport|reisepass|passaporto|passaporte|document|documento|identity|identidad|ausweis|id|cnic|nic|dni|nie|student|estudiante|matrikel|matricola|matriculation|enrol?ment|registration|roll|licen[cs]e|licencia|f[uü]hrerschein)(?: card)?\s{0,3}(?:no\.?|n[oº°]\.?|nr\.?|num(?:ber)?\.?|nummer|n[uú]mero|#|id)?\s{0,3}[:#.-]?\s{0,3}(?<value>[A-Z0-9][A-Z0-9 /-]{3,22}[A-Z0-9])\b/dgi;

const RULES: Readonly<Partial<Record<RedactionEntityType, Rule>>> = {
  EMAIL: (t) => matches(t, EMAIL, 'EMAIL'),
  PHONE: (t) =>
    matches(t, PHONE, 'PHONE', (v) => {
      const n = digits(v).length;
      return n >= 8 && n <= 15 && !ISO_DATE.test(v.trim());
    }),
  PAYMENT_CARD: (t) => matches(t, CARD, 'PAYMENT_CARD', luhn),
  IBAN: (t) => matches(t, IBAN, 'IBAN', ibanValid),
  IP_ADDRESS: (t) => [
    ...matches(t, IPV4, 'IP_ADDRESS', (v) => v.split('.').every((o) => Number(o) <= 255)),
    ...matches(t, IPV6, 'IP_ADDRESS', isIPv6),
  ],
  URL: (t) => matches(t, URL, 'URL'),
  PASSPORT_MRZ: (t) => matches(t, MRZ, 'PASSPORT_MRZ'),
  DOCUMENT_NUMBER: (t) => {
    const spans: DetectedSpan[] = [];
    for (const m of t.matchAll(LABELLED)) {
      const value = m.groups?.['value'];
      const range = m.indices?.groups?.['value'];
      if (value === undefined || range === undefined || !/\d/.test(value)) continue;
      spans.push({ type: 'DOCUMENT_NUMBER', start: range[0], end: range[1], score: 1 });
    }
    return spans;
  },
};

export function ruleCovers(type: string): boolean {
  return Object.hasOwn(RULES, type);
}

export function detectWithRules(text: string, types: readonly string[]): DetectedSpan[] {
  return types.flatMap((type) => (ruleCovers(type) ? RULES[type as RedactionEntityType]!(text) : []));
}

// IPv6 syntax check (RFC 4291 text forms, with an optional trailing IPv4); core/ imports no node:net.
const HEX_GROUP = /^[0-9a-f]{1,4}$/i;
const IPV4_TAIL = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
function isIPv6(value: string): boolean {
  const halves = value.split('::');
  if (halves.length > 2) return false;
  const groups = (part: string): string[] | undefined => {
    if (part === '') return [];
    const g = part.split(':');
    const last = g[g.length - 1]!;
    if (IPV4_TAIL.test(last)) g.splice(-1, 1, '0', '0');
    return g.every((x) => HEX_GROUP.test(x)) ? g : undefined;
  };
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (head === undefined || tail === undefined) return false;
  if (halves.length === 2 && halves[0]!.includes('.')) return false;
  const n = head.length + tail.length;
  return halves.length === 2 ? n <= 7 : n === 8;
}
