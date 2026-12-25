import { describe, expect, it } from 'vitest';
import { chunkText } from './chunker.js';

describe('chunkText', () => {
  it('keeps short documents in one chunk with exact offsets', () => {
    expect(chunkText('Hello world.')).toEqual([{ index: 0, start: 0, end: 12, text: 'Hello world.' }]);
  });

  it('splits long text on boundaries with overlap, covering every character', () => {
    const text = Array.from({ length: 400 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(5);
    for (const [i, c] of chunks.entries()) {
      expect(c.index).toBe(i);
      expect(text.slice(c.start, c.end)).toBe(c.text);
      expect(c.text.length).toBeLessThanOrEqual(1_200);
      if (i > 0) expect(c.start).toBeLessThan(chunks[i - 1]!.end); // overlap
    }
    expect(chunks[0]!.start).toBe(0);
    expect(chunks.at(-1)!.end).toBe(text.length);
  });

  it('is deterministic and normalizes line endings', () => {
    const text = 'a\r\nb\r\n'.repeat(500);
    expect(chunkText(text)).toEqual(chunkText(text));
    expect(chunkText(text).every((c) => !c.text.includes('\r'))).toBe(true);
  });

  it('drops whitespace-only input', () => {
    expect(chunkText('   \n\n  ')).toEqual([]);
  });
});
