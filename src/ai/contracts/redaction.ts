import { z } from 'zod';

// PII redaction before the gateway (ADR 0029). Provider-neutral: these are Praetor's entity types,
// whatever detector finds them. The model receives placeholders such as [[EMAIL_1]] instead of
// the values; the mapping lives only in the memory of the request.

export const REDACTION_ENTITY_TYPES = [
  'PERSON',
  'LOCATION',
  'ORGANIZATION',
  'NATIONALITY',
  'DATE_TIME',
  'EMAIL',
  'PHONE',
  'PAYMENT_CARD',
  'IBAN',
  'BANK_ACCOUNT',
  'IP_ADDRESS',
  'URL',
  'CRYPTO_WALLET',
  'NATIONAL_ID',
  'PASSPORT_NUMBER',
  'DRIVER_LICENSE',
  'TAX_ID',
  'MEDICAL_ID',
  'PASSPORT_MRZ',
  'DOCUMENT_NUMBER',
] as const;
export type RedactionEntityType = (typeof REDACTION_ENTITY_TYPES)[number];

// Used when neither the policy nor the request names entities. Left out by default because they
// are usually what the task is about: organisations, dates, URLs.
export const DEFAULT_REDACTION_ENTITIES: readonly RedactionEntityType[] = REDACTION_ENTITY_TYPES.filter(
  (t) => t !== 'ORGANIZATION' && t !== 'DATE_TIME' && t !== 'URL',
);

// Types the in-process rules can find when the detector service is unavailable (fallback).
export const RULE_ENTITY_TYPES: readonly RedactionEntityType[] = [
  'EMAIL',
  'PHONE',
  'PAYMENT_CARD',
  'IBAN',
  'IP_ADDRESS',
  'URL',
  'PASSPORT_MRZ',
  'DOCUMENT_NUMBER',
];

// Languages with name and place detection. Others are not offered: their spaCy models carry
// copyleft or restricted-use licences (ADR 0029).
export const REDACTION_LANGUAGES = ['en', 'de'] as const;
export type RedactionLanguage = (typeof REDACTION_LANGUAGES)[number];

// How image and document parts are redacted: `text` sends only the redacted OCR text (the
// original pixels never reach the model); `image` sends each page with black boxes over detected
// text (photos, signatures, barcodes and missed text stay visible).
export const REDACTION_DOCUMENT_MODES = ['text', 'image'] as const;
export type RedactionDocumentMode = (typeof REDACTION_DOCUMENT_MODES)[number];

export const CUSTOM_PATTERN_NAME = /^[A-Z][A-Z0-9_]{0,31}$/;

// A tenant-defined pattern, counted as CUSTOM_<name>.
export const customPatternSchema = z.strictObject({
  name: z.string().regex(CUSTOM_PATTERN_NAME, 'must be upper case letters, digits and _'),
  pattern: z
    .string()
    .min(1)
    .max(500)
    .refine((p) => {
      try {
        new RegExp(p, 'u');
        return true;
      } catch {
        return false;
      }
    }, 'must be a valid regular expression'),
  score: z.number().min(0).max(1).default(0.6),
});
export type CustomPattern = z.infer<typeof customPatternSchema>;

export const redactionEntitySchema = z.union([
  z.enum(REDACTION_ENTITY_TYPES),
  z.string().regex(/^CUSTOM_[A-Z][A-Z0-9_]{0,31}$/),
]);

// The per-request switch. Omit it to follow the product policy (`required` applies redaction;
// otherwise none).
export const redactionRequestSchema = z.strictObject({
  enabled: z.boolean().default(true),
  // Narrows the policy's entity set; cannot widen it.
  entities: z.array(redactionEntitySchema).min(1).max(64).optional(),
  language: z.enum(REDACTION_LANGUAGES).optional(),
  documentMode: z.enum(REDACTION_DOCUMENT_MODES).optional(),
  // Put the original values back into the model's output where it kept a placeholder exactly.
  restore: z.boolean().default(false),
});
export type RedactionRequest = z.infer<typeof redactionRequestSchema>;

export const REDACTION_POLICY_MODES = ['off', 'allowed', 'required'] as const;
export type RedactionPolicyMode = (typeof REDACTION_POLICY_MODES)[number];

// Product policy (ADR 0029). Compiled into the scope snapshot.
export const redactionPolicySchema = z.strictObject({
  mode: z.enum(REDACTION_POLICY_MODES).default('off'),
  // null = DEFAULT_REDACTION_ENTITIES.
  entities: z.array(z.enum(REDACTION_ENTITY_TYPES)).min(1).max(64).nullable().default(null),
  language: z.enum(REDACTION_LANGUAGES).default('en'),
  // Document modes requests may use; the first is the default.
  documentModes: z
    .array(z.enum(REDACTION_DOCUMENT_MODES))
    .min(1)
    .max(2)
    .refine((m) => new Set(m).size === m.length, 'must not repeat a mode')
    .default(['text']),
  customPatterns: z
    .array(customPatternSchema)
    .max(20)
    .refine((p) => new Set(p.map((x) => x.name)).size === p.length, 'pattern names must be unique')
    .default([]),
});
export type RedactionPolicy = z.infer<typeof redactionPolicySchema>;

export const DEFAULT_REDACTION_POLICY: RedactionPolicy = {
  mode: 'off',
  entities: null,
  language: 'en',
  documentModes: ['text'],
  customPatterns: [],
};

// What the response reports: counts by type, never values, positions or the mapping.
export interface RedactionSummary {
  readonly applied: true;
  // `full`: the detector service; `rules`: in-process rules only (the service was unavailable and
  // every requested type has a rule).
  readonly engine: 'full' | 'rules';
  readonly language: RedactionLanguage;
  readonly documentMode?: RedactionDocumentMode;
  readonly entities: Readonly<Record<string, number>>;
  // With restore: placeholders put back, and placeholder-like tokens the model altered or invented.
  readonly restored?: number;
  readonly unresolved?: number;
}

// Placeholder grammar: [[TYPE_N]], e.g. [[EMAIL_1]] or [[CUSTOM_APP_REF_2]].
export const PLACEHOLDER_PATTERN = /\[\[([A-Z][A-Z0-9_]*?)_(\d{1,6})\]\]/g;
