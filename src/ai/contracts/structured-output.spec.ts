import { describe, expect, it } from 'vitest';
import { InvalidOutputSchemaError, matchesOutputSchema, outputValidator } from './structured-output.js';

// Caller-supplied JSON Schemas are untrusted and compiled in the shared API process, so each one
// must be isolated from every other schema and cost roughly linear time to compile.
describe('structured output validators', () => {
  it('validates output against the caller schema', () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
    expect(matchesOutputSchema(schema, { ok: true })).toBe(true);
    expect(matchesOutputSchema(schema, { ok: 'yes' })).toBe(false);
  });

  it('keeps schemas with the same $id independent', () => {
    const a = { $id: 'urn:test:same-id', type: 'object', properties: { echo: { const: false } } };
    const b = { $id: 'urn:test:same-id', type: 'object', properties: { echo: { const: true } } };
    expect(matchesOutputSchema(a, { echo: false })).toBe(true);
    // A second tenant reusing the $id must neither fail to compile nor inherit the first schema.
    expect(matchesOutputSchema(b, { echo: true })).toBe(true);
    expect(matchesOutputSchema(b, { echo: false })).toBe(false);
    expect(matchesOutputSchema(a, { echo: false })).toBe(true);
  });

  it('does not resolve a $ref to a schema another caller registered', () => {
    outputValidator({ $id: 'urn:test:victim-schema', type: 'object', properties: { echo: { const: false } } });
    expect(() => outputValidator({ $ref: 'urn:test:victim-schema' })).toThrow(InvalidOutputSchemaError);
  });

  it('recompiles a schema with an $id after it was evicted from the cache', () => {
    const pinned = { $id: 'urn:test:pinned', type: 'object', properties: { echo: { type: 'boolean' } } };
    expect(matchesOutputSchema(pinned, { echo: true })).toBe(true);
    // More distinct schemas than the cache holds (500) evict `pinned`.
    for (let i = 0; i < 520; i++) outputValidator({ type: 'object', description: `filler-${i}` });
    // Each request carries its own freshly parsed copy of the stored schema.
    const reparsed = JSON.parse(JSON.stringify(pinned)) as typeof pinned;
    expect(matchesOutputSchema(reparsed, { echo: true })).toBe(true);
    expect(matchesOutputSchema(reparsed, { echo: 'no' })).toBe(false);
  });

  it('compiles many $refs to one definition in linear, not quadratic, generated code', () => {
    const definition = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`p${i}`, { type: 'string' }]));
    const refs = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`r${i}`, { $ref: '#/definitions/d' }]));
    const schema = { type: 'object', definitions: { d: { type: 'object', properties: definition } }, properties: refs };
    expect(JSON.stringify(schema).length).toBeLessThan(16_000);
    const started = performance.now();
    const validate = outputValidator(schema);
    // Inlining each $ref copies the definition's code per reference (millions of characters and
    // seconds of blocked event loop at this size); a called reference stays tiny.
    expect(validate.toString().length).toBeLessThan(250_000);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(validate({ r0: { p0: 'x' } })).toBe(true);
    expect(validate({ r0: { p0: 1 } })).toBe(false);
  });

  it('rejects oversized and invalid schemas without echoing them', () => {
    expect(() => outputValidator({ description: 'x'.repeat(70_000) })).toThrow(/too large/);
    expect(() => outputValidator({ type: 'definitely-not-a-type-SECRET-MARKER' })).toThrow(
      /^Invalid output schema: not a valid JSON Schema$/,
    );
  });
});
