export interface Passage {
  readonly source: number;
  readonly text: string;
}

const TARGET_CHARS = 600;
const MAX_CHARS = 1_200;

// Splits a page into quotable passages on paragraph boundaries, so a citation is always text that
// is on the page.
export function splitPassages(text: string): string[] {
  const passages: string[] = [];
  let current = '';
  for (const block of text.split(/\n{2,}/)) {
    for (const piece of chop(block.trim())) {
      if (current !== '' && (current.length >= TARGET_CHARS || current.length + piece.length + 2 > MAX_CHARS)) {
        passages.push(current);
        current = '';
      }
      current = current === '' ? piece : `${current}\n\n${piece}`;
    }
  }
  if (current !== '') passages.push(current);
  return passages;
}

// Cuts an oversized block at a line, sentence or word end.
function chop(block: string): string[] {
  const pieces: string[] = [];
  let rest = block;
  while (rest.length > MAX_CHARS) {
    const head = rest.slice(0, MAX_CHARS);
    const at = [head.lastIndexOf('\n'), head.lastIndexOf('. ') + 1, head.lastIndexOf(' ')].find(
      (i) => i > MAX_CHARS / 2,
    );
    const cut = at ?? MAX_CHARS;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest !== '') pieces.push(rest);
  return pieces;
}

// The passages most relevant to the question, by term overlap weighted by rarity (BM25 without
// tuning). The opening passage of every source is always included, for context and for languages
// the word split does not serve. Returned in reading order.
export function selectPassages(question: string, sources: readonly string[], limit: number): Passage[] {
  const all = sources.flatMap((text, source) =>
    splitPassages(text).map((passage, position) => ({ source, position, text: passage, terms: words(passage) })),
  );
  const query = [...new Set(words(question))].filter((w) => w.length > 1);
  const average = all.reduce((n, p) => n + p.terms.length, 0) / Math.max(all.length, 1);
  const weight = new Map(
    query.map((term) => {
      const containing = all.filter((p) => p.terms.includes(term)).length;
      return [term, Math.log(1 + (all.length - containing + 0.5) / (containing + 0.5))];
    }),
  );
  const scored = all.map((p) => {
    let score = 0;
    for (const term of query) {
      const count = p.terms.filter((t) => t === term).length;
      if (count > 0) {
        score += (weight.get(term)! * count * 2.2) / (count + 1.2 * (0.25 + (0.75 * p.terms.length) / average));
      }
    }
    return { ...p, score: p.position === 0 ? Infinity : score };
  });
  return scored
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score || a.position - b.position)
    .slice(0, limit)
    .sort((a, b) => a.source - b.source || a.position - b.position)
    .map(({ source, text }) => ({ source, text }));
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}
