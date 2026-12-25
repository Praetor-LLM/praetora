import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PlaceholderMap, resolveOverlaps, StreamRestorer } from './placeholder-map.js';

const span = (type: string, text: string, value: string, from = 0, score = 0.9) => {
  const start = text.indexOf(value, from);
  return { type, start, end: start + value.length, score };
};

describe('PlaceholderMap', () => {
  it('replaces values with typed, numbered placeholders, reusing them for the same value', () => {
    const map = new PlaceholderMap();
    const text = 'Maria Fakename wrote to anna.fake@example.com; Maria Fakename again.';
    const out = map.replace(text, [
      span('PERSON', text, 'Maria Fakename'),
      span('EMAIL', text, 'anna.fake@example.com'),
      span('PERSON', text, 'Maria Fakename', 10),
    ]);
    expect(out).toBe('[[PERSON_1]] wrote to [[EMAIL_1]]; [[PERSON_1]] again.');
    expect(map.counts()).toEqual({ EMAIL: 1, PERSON: 2 });
    // Same value, different case or spacing, same placeholder; a new value gets the next number.
    expect(
      map.replace('MARIA  FAKENAME and Juan Ficticio', [
        { type: 'PERSON', start: 0, end: 15, score: 1 },
        { type: 'PERSON', start: 20, end: 33, score: 1 },
      ]),
    ).toBe('[[PERSON_1]] and [[PERSON_2]]');
  });

  it('keeps the longest of overlapping detections', () => {
    expect(
      resolveOverlaps([
        { type: 'PHONE', start: 5, end: 12, score: 0.9 },
        { type: 'PAYMENT_CARD', start: 0, end: 19, score: 1 },
        { type: 'EMAIL', start: 25, end: 30, score: 1 },
      ]).map((s) => s.type),
    ).toEqual(['PAYMENT_CARD', 'EMAIL']);
  });

  it('restores exact placeholders and counts altered or invented ones as unresolved', () => {
    const map = new PlaceholderMap();
    map.replace('anna.fake@example.com', [{ type: 'EMAIL', start: 0, end: 21, score: 1 }]);
    const r = map.restore('Send to [[EMAIL_1]], not [EMAIL_1], [[EMAIL 1]] or [[EMAIL_2]]. See [[wiki]].');
    expect(r.text).toBe('Send to anna.fake@example.com, not [EMAIL_1], [[EMAIL 1]] or [[EMAIL_2]]. See [[wiki]].');
    expect(r.stats).toEqual({ restored: 1, unresolved: 3 });
  });

  it('restores string values in JSON, not keys', () => {
    const map = new PlaceholderMap();
    map.replace('X1234567Q', [{ type: 'DOCUMENT_NUMBER', start: 0, end: 9, score: 1 }]);
    const r = map.restoreJson({
      '[[DOCUMENT_NUMBER_1]]': 1,
      doc: '[[DOCUMENT_NUMBER_1]]',
      list: ['[[DOCUMENT_NUMBER_1]]', 2],
    });
    expect(r.value).toEqual({ '[[DOCUMENT_NUMBER_1]]': 1, doc: 'X1234567Q', list: ['X1234567Q', 2] });
    expect(r.stats.restored).toBe(2);
  });

  it('never serializes or prints its values', () => {
    const map = new PlaceholderMap();
    map.replace('anna.fake@example.com', [{ type: 'EMAIL', start: 0, end: 21, score: 1 }]);
    expect(JSON.stringify({ map })).toBe('{"map":{}}');
    expect(inspect(map, { depth: 5, showHidden: true })).not.toContain('anna.fake');
    expect(`${String(map)}`).not.toContain('anna.fake');
  });

  it('counts masked image detections without placeholders', () => {
    const map = new PlaceholderMap();
    map.countMasked('PERSON');
    map.countMasked('PERSON');
    expect(map.counts()).toEqual({ PERSON: 2 });
    expect(map.size).toBe(0);
  });
});

describe('StreamRestorer', () => {
  const setup = () => {
    const map = new PlaceholderMap();
    map.replace('anna.fake@example.com', [{ type: 'EMAIL', start: 0, end: 21, score: 1 }]);
    return new StreamRestorer(map);
  };

  it('restores placeholders split across deltas', () => {
    const r = setup();
    const out = ['Write to [', '[EMA', 'IL_', '1]', '] now [x] done'].map((d) => r.push(d)).join('') + r.flush();
    expect(out).toBe('Write to anna.fake@example.com now [x] done');
    expect(r.stats()).toEqual({ restored: 1, unresolved: 0 });
  });

  it('releases text that is not a placeholder', () => {
    const r = setup();
    expect(r.push('a [link text that is long')).toBe('a [link text that is long');
    expect(r.push(' and [[EMAIL_')).toBe(' and ');
    expect(r.flush()).toBe('[[EMAIL_');
  });
});
