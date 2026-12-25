import { describe, expect, it } from 'vitest';
import { selectPassages, splitPassages } from './passages.js';

describe('splitPassages', () => {
  it('splits on paragraphs and cuts oversized blocks at word ends without losing text', () => {
    const text = `${'word '.repeat(1_000).trim()}\n\nshort`;
    const passages = splitPassages(text);
    expect(passages.every((p) => p.length <= 1_200 && p !== '')).toBe(true);
    expect(passages.join(' ').replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '));
  });
});

describe('selectPassages', () => {
  const filler = (n: number) => Array.from({ length: n }, () => 'Garden life and sport. '.repeat(30)).join('\n\n');
  it('finds the passage that answers the question and keeps reading order', () => {
    const picked = selectPassages(
      'What battery rating is required?',
      [`${filler(5)}\n\nThe required battery rating is 6.5. ${'x '.repeat(300)}\n\n${filler(5)}`, filler(2)],
      4,
    );
    expect(picked.some((p) => p.source === 0 && p.text.includes('battery rating is 6.5'))).toBe(true);
    expect(picked.map((p) => p.source)).toEqual([...picked.map((p) => p.source)].sort());
    expect(picked.some((p) => p.source === 1)).toBe(true);
  });
  it('still returns the openings when no word matches', () => {
    expect(selectPassages('入学要件は?', ['Alpha', 'Beta'], 5).map((p) => p.text)).toEqual(['Alpha', 'Beta']);
    expect(selectPassages('q', [], 5)).toEqual([]);
  });
});
