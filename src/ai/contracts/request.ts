import { z } from 'zod';
import { ID_PATTERN } from '../../common/tenancy-primitives.js';
import { MODEL_ID_PATTERN, REASONING_EFFORTS } from './models.js';
import { redactionRequestSchema } from './redaction.js';

// Consumer-facing request contract (v1). Strict objects: unknown fields, including any attempt
// to pass tenant/product identity, are rejected. Identity comes only from the authenticated
// RequestContext.

export const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/;

export const chatMessageSchema = z.strictObject({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().min(1).max(200_000),
});

// Content parts (ADR 0026). Binary data is inline base64 only: the platform never fetches URLs and
// never stores the bytes. Per-model support is a catalog capability (image_input, document_input).
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const DOCUMENT_MEDIA_TYPES = ['application/pdf'] as const;
// Upper bounds of the contract; the effective limit is also HTTP_BODY_LIMIT (413 before processing).
export const MAX_PART_BASE64_CHARS = 20_000_000;
export const MAX_BINARY_PARTS = 10;
const base64Data = z
  .string()
  .min(4)
  .max(MAX_PART_BASE64_CHARS)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'must be base64 without a data: prefix');

export const contentPartSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string().min(1).max(200_000) }),
  z.strictObject({ type: z.literal('image'), mediaType: z.enum(IMAGE_MEDIA_TYPES), data: base64Data }),
  z.strictObject({ type: z.literal('document'), mediaType: z.enum(DOCUMENT_MEDIA_TYPES), data: base64Data }),
]);

// A message in a text.generate request: text, or a list of parts. Stored prompt templates stay
// text-only (chatMessageSchema).
export const requestMessageSchema = z.strictObject({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.union([z.string().min(1).max(200_000), z.array(contentPartSchema).min(1).max(20)]),
});

export const textGenerateInputSchema = z.strictObject({
  messages: z
    .array(requestMessageSchema)
    .min(1)
    .max(200)
    .refine(
      (messages) => binaryParts(messages) <= MAX_BINARY_PARTS,
      `at most ${MAX_BINARY_PARTS} image or document parts per request`,
    ),
  maxOutputTokens: z.number().int().min(1).max(64_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  // Provider-neutral thinking effort (ADR 0028). Omit for the provider's default.
  reasoning: z.strictObject({ effort: z.enum(REASONING_EFFORTS) }).optional(),
});

export const textEmbedInputSchema = z.strictObject({
  texts: z.array(z.string().min(1).max(32_000)).min(1).max(256),
});

export const responseFormatSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text') }),
  z.strictObject({
    type: z.literal('json_schema'),
    name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    // A JSON Schema object; validated for shape here, enforced on output later.
    schema: z.record(z.string(), z.unknown()),
  }),
]);

// Pins a stored prompt template version. Variable values are untrusted user content:
// they are inserted verbatim into the template and never re-expanded.
export const PROMPT_NAME_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;

export const promptReferenceSchema = z.strictObject({
  name: z.string().regex(PROMPT_NAME_PATTERN),
  version: z.number().int().min(1),
  variables: z
    .record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.string().max(200_000))
    .refine((v) => Object.keys(v).length <= 50, 'at most 50 variables')
    .default({}),
});

export const aiRequestSchema = z.strictObject({
  capability: z.string().regex(CAPABILITY_ID_PATTERN),
  capabilityVersion: z.number().int().min(1).optional(),
  // Optional requested model; subject to model policy. Omit to use the default.
  model: z.string().regex(MODEL_ID_PATTERN).optional(),
  // Validated against the capability's own input schema. With `prompt`, the template supplies
  // the messages and `input` may carry only the other generation settings.
  input: z.unknown().optional(),
  prompt: promptReferenceSchema.optional(),
  responseFormat: responseFormatSchema.optional(),
  // The caller states that the request contains personal data (ADR 0027). Accepted only when the
  // product enabled personal data mode and the model is verified for it.
  dataClass: z.literal('personal').optional(),
  // PII redaction before the gateway (ADR 0029). Subject to the product's redaction policy.
  redaction: redactionRequestSchema.optional(),
  timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
  // Deduplicates retries of the same logical request.
  idempotencyKey: z.string().regex(ID_PATTERN).optional(),
  // Product-defined labels for the product's own reporting. Never sent to the gateway.
  metadata: z
    .record(z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/), z.string().max(128))
    .refine((m) => Object.keys(m).length <= 16, 'at most 16 metadata keys')
    .optional(),
});

export type ContentPart = z.infer<typeof contentPartSchema>;
export type RequestMessage = z.infer<typeof requestMessageSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;

function binaryParts(messages: readonly RequestMessage[]): number {
  return messages.reduce(
    (n, m) => n + (typeof m.content === 'string' ? 0 : m.content.filter((p) => p.type !== 'text').length),
    0,
  );
}

// Which input modalities a message list uses; the router checks them against model capabilities.
export function inputModalities(messages: readonly RequestMessage[]): ('image_input' | 'document_input')[] {
  const parts = messages.flatMap((m) => (typeof m.content === 'string' ? [] : m.content));
  return [
    ...(parts.some((p) => p.type === 'image') ? (['image_input'] as const) : []),
    ...(parts.some((p) => p.type === 'document') ? (['document_input'] as const) : []),
  ];
}

// Characters of text across all messages (binary parts are bounded by size limits instead).
export function textChars(messages: readonly RequestMessage[]): number {
  return messages.reduce(
    (n, m) =>
      n +
      (typeof m.content === 'string'
        ? m.content.length
        : m.content.reduce((k, p) => k + (p.type === 'text' ? p.text.length : 0), 0)),
    0,
  );
}
export type TextGenerateInput = z.infer<typeof textGenerateInputSchema>;
export type TextEmbedInput = z.infer<typeof textEmbedInputSchema>;
export type ResponseFormat = z.infer<typeof responseFormatSchema>;
export type AIRequest = z.infer<typeof aiRequestSchema>;
export type PromptReference = z.infer<typeof promptReferenceSchema>;
