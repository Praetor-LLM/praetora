import { type DetectedSpan } from './rules.js';

// The request-scoped mapping between placeholders and original values (ADR 0029). It exists only
// in the memory of one request: it never serializes (toJSON and inspect show nothing), and nothing
// outside this file can read a value except through restore().

const PLACEHOLDER = /\[\[([A-Z][A-Z0-9_]*?)_(\d{1,6})\]\]/g;
// Near-misses the model may produce from a placeholder: single brackets, spaces, other separators.
const NEAR_PLACEHOLDER = /\[{1,2} ?([A-Z][A-Z0-9_]*[A-Z])[ _-]?(\d{1,6}) ?\]{1,2}/g;

export interface RestoreStats {
  readonly restored: number;
  readonly unresolved: number;
}

// Overlapping detections: keep the longest, then the highest score, then the earliest.
export function resolveOverlaps(spans: readonly DetectedSpan[]): DetectedSpan[] {
  const sorted = [...spans]
    .filter((s) => s.end > s.start)
    .sort((a, b) => b.end - b.start - (a.end - a.start) || b.score - a.score || a.start - b.start);
  const kept: DetectedSpan[] = [];
  for (const span of sorted) {
    if (kept.every((k) => span.end <= k.start || span.start >= k.end)) kept.push(span);
  }
  return kept.sort((a, b) => a.start - b.start);
}

export class PlaceholderMap {
  readonly #byKey = new Map<string, string>();
  readonly #values = new Map<string, string>();
  readonly #next = new Map<string, number>();
  readonly #counts = new Map<string, number>();
  readonly #types = new Set<string>();

  // Replaces each detected span with its placeholder. The same value of the same type gets the
  // same placeholder everywhere in the request.
  replace(text: string, spans: readonly DetectedSpan[]): string {
    let out = '';
    let at = 0;
    for (const span of resolveOverlaps(spans)) {
      if (span.start < at || span.end > text.length) continue;
      out += text.slice(at, span.start) + this.placeholder(span.type, text.slice(span.start, span.end));
      at = span.end;
    }
    return out + text.slice(at);
  }

  // Counts a detection that was masked in an image: there is no placeholder to restore.
  countMasked(type: string): void {
    this.#types.add(type);
    this.#counts.set(type, (this.#counts.get(type) ?? 0) + 1);
  }

  counts(): Record<string, number> {
    return Object.fromEntries([...this.#counts].sort(([a], [b]) => a.localeCompare(b)));
  }

  restore(text: string): { text: string; stats: RestoreStats } {
    let restored = 0;
    const replaced = text.replace(PLACEHOLDER, (token) => {
      const value = this.#values.get(token);
      if (value === undefined) return token;
      restored++;
      return value;
    });
    let unresolved = 0;
    for (const m of replaced.matchAll(NEAR_PLACEHOLDER)) {
      const type = m[1]!;
      if (this.#types.has(type) || /^CUSTOM_/.test(type)) unresolved++;
    }
    return { text: replaced, stats: { restored, unresolved } };
  }

  // Restores string values inside parsed JSON (structured output). Keys are left as they are.
  restoreJson(value: unknown): { value: unknown; stats: RestoreStats } {
    let restored = 0;
    let unresolved = 0;
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') {
        const r = this.restore(v);
        restored += r.stats.restored;
        unresolved += r.stats.unresolved;
        return r.text;
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v !== null && typeof v === 'object') {
        return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
      }
      return v;
    };
    const out = walk(value);
    return { value: out, stats: { restored, unresolved } };
  }

  get size(): number {
    return this.#values.size;
  }

  toJSON(): Record<string, never> {
    return {};
  }

  toString(): string {
    return '[PlaceholderMap]';
  }

  // Node's util.inspect hook, by its registered symbol (core/ imports no node:util).
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return 'PlaceholderMap {}';
  }

  private placeholder(type: string, value: string): string {
    this.#types.add(type);
    this.#counts.set(type, (this.#counts.get(type) ?? 0) + 1);
    const key = `${type}\u0000${value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()}`;
    const existing = this.#byKey.get(key);
    if (existing !== undefined) return existing;
    const n = (this.#next.get(type) ?? 0) + 1;
    this.#next.set(type, n);
    const token = `[[${type}_${n}]]`;
    this.#byKey.set(key, token);
    this.#values.set(token, value);
    return token;
  }
}

// Streaming restore: holds back text that could be the start of a placeholder split across
// deltas, and releases it once it is complete or clearly not one.
export class StreamRestorer {
  #pending = '';
  #restored = 0;
  #unresolved = 0;

  constructor(private readonly map: PlaceholderMap) {}

  push(delta: string): string {
    this.#pending += delta;
    const cut = this.safeLength();
    const ready = this.#pending.slice(0, cut);
    this.#pending = this.#pending.slice(cut);
    return this.emit(ready);
  }

  flush(): string {
    const rest = this.#pending;
    this.#pending = '';
    return this.emit(rest);
  }

  stats(): RestoreStats {
    return { restored: this.#restored, unresolved: this.#unresolved };
  }

  private emit(text: string): string {
    if (text === '') return '';
    const r = this.map.restore(text);
    this.#restored += r.stats.restored;
    this.#unresolved += r.stats.unresolved;
    return r.text;
  }

  // Everything before the last "[" that may still open a placeholder (within its maximum length).
  private safeLength(): number {
    const text = this.#pending;
    const open = text.lastIndexOf('[');
    if (open === -1) return text.length;
    const tail = text.slice(open);
    // A placeholder is at most "[[" + 64 + "_" + 6 + "]]" characters.
    if (tail.length > 80 || tail.includes(']]') || /\s/.test(tail.replace(/^\[\[?/, ''))) {
      return text.length;
    }
    const start = open > 0 && text[open - 1] === '[' ? open - 1 : open;
    return start;
  }
}
