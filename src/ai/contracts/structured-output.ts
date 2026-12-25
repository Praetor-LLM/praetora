import { createHash } from 'node:crypto';
import { Ajv, type ValidateFunction } from 'ajv';

// Server-side validation of structured output. JSON Schema (draft-07 dialect, Ajv
// strict mode) is compiled once per distinct schema and enforced on every structured response,
// whether or not the provider also enforced it: model output is untrusted.
//
// Schemas are caller-supplied, so each one is compiled by its own short-lived Ajv instance. A
// shared instance would keep every schema (and every `$id`) for the life of the process, let one
// product's `$id`/`$ref` collide with or resolve to another's, and grow without bound past the
// LRU below. `inlineRefs: false` keeps compile cost linear: with inlining, N `$ref`s to one
// definition generate N copies of its code (quadratic in schema size) on the request thread.
export const MAX_OUTPUT_SCHEMA_BYTES = 64 * 1024;

const AJV_OPTIONS = {
  strict: true,
  allErrors: false,
  validateFormats: false,
  inlineRefs: false,
  addUsedSchema: false,
} as const;
const cache = new Map<string, ValidateFunction>();
const CACHE_LIMIT = 500;

export class InvalidOutputSchemaError extends Error {
  constructor(reason: string) {
    super(`Invalid output schema: ${reason}`);
    this.name = 'InvalidOutputSchemaError';
  }
}

// Compiles (or returns the cached) validator. Throws InvalidOutputSchemaError for schemas that
// are too large, not objects or rejected by Ajv strict mode. The message never echoes the schema.
export function outputValidator(schema: Readonly<Record<string, unknown>>): ValidateFunction {
  const serialized = JSON.stringify(schema);
  if (Buffer.byteLength(serialized) > MAX_OUTPUT_SCHEMA_BYTES) throw new InvalidOutputSchemaError('too large');
  const key = createHash('sha256').update(serialized).digest('hex');
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let validate: ValidateFunction;
  try {
    validate = new Ajv(AJV_OPTIONS).compile(schema);
  } catch {
    throw new InvalidOutputSchemaError('not a valid JSON Schema');
  }
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, validate);
  return validate;
}

// True if `value` satisfies `schema`. Validation details are not returned: they can quote output.
export function matchesOutputSchema(schema: Readonly<Record<string, unknown>>, value: unknown): boolean {
  return outputValidator(schema)(value);
}
