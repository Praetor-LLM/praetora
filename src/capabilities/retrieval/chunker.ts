// Deterministic text chunker. Bump CHUNKER_VERSION when the algorithm or parameters
// change: chunks from older versions are then reported as stale so products can resend.
export const CHUNKER_VERSION = 'chars-1200-200.v1';
const CHUNK_SIZE = 1_200;
const OVERLAP = 200;

export interface TextChunk {
  readonly index: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

// Splits on paragraph, sentence or word boundaries near the size limit, with overlap so context
// spans chunk edges. Offsets refer to the normalized text (line endings normalized to \n).
export function chunkText(raw: string): TextChunk[] {
  const text = raw.replace(/\r\n?/g, '\n');
  const chunks: TextChunk[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK_SIZE, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const breakAt = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('. '), window.lastIndexOf(' '));
      if (breakAt > CHUNK_SIZE / 2) end = start + breakAt + 1;
    }
    const slice = text.slice(start, end);
    if (slice.trim().length > 0) chunks.push({ index: chunks.length, start, end, text: slice });
    if (end >= text.length) break;
    start = Math.max(end - OVERLAP, start + 1);
  }
  return chunks;
}
