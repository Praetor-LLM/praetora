import { type ReactNode } from 'react';

// Turns "[2]" and "[1, 3]" markers into buttons that point at the cited sources. Text stays text,
// and markers without a matching source are left as written.
export function WithCitations({
  text,
  refs,
  onCite,
}: {
  text: string;
  refs: readonly number[];
  onCite: (ref: number) => void;
}) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(/\[(\d{1,3}(?:\s*,\s*\d{1,3}){0,20})\]/g)) {
    const cited = m[1]!.split(',').map(Number);
    if (!cited.every((ref) => refs.includes(ref))) continue;
    parts.push(text.slice(last, m.index));
    for (const [i, ref] of cited.entries()) {
      parts.push(
        <button
          key={`${m.index}-${i}`}
          type="button"
          className="cite"
          onClick={() => onCite(ref)}
          aria-label={`Source ${ref}`}
        >
          {ref}
        </button>,
      );
    }
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  return <div className="output-text">{parts}</div>;
}
