import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

export interface PdfText {
  readonly title: string | null;
  readonly text: string;
  readonly truncated: boolean;
}

const MAX_PAGES = 300;
const MAX_CHARS = 2_000_000;
const MAX_WORKERS = 2;

// The PDF is untrusted and pdf.js is a large parser, so it runs in its own thread with a memory
// limit, no environment variables, and a caller deadline that terminates it. Inline source: the
// worker then loads the same way from src/ (tests) and dist/.
const SOURCE = `
import { parentPort, workerData } from 'node:worker_threads';
const { getDocumentProxy } = await import(workerData.unpdf);
const pdf = await getDocumentProxy(workerData.bytes, { isEvalSupported: false, verbosity: 0 });
const info = await pdf.getMetadata().then((m) => m.info, () => undefined);
const parts = [];
let size = 0;
let n = 0;
while (n < pdf.numPages && n < workerData.maxPages && size < workerData.maxChars) {
  const page = await pdf.getPage(++n);
  const content = await page.getTextContent();
  let text = '';
  for (const item of content.items) if (typeof item.str === 'string') text += item.str + (item.hasEOL ? '\\n' : '');
  parts.push(text);
  size += text.length;
  page.cleanup();
}
parentPort.postMessage({
  title: typeof info?.Title === 'string' ? info.Title : null,
  text: parts.join('\\n\\n').slice(0, workerData.maxChars),
  truncated: n < pdf.numPages || size > workerData.maxChars,
});
`;

let unpdf: string | undefined;
let running = 0;
const waiting: (() => void)[] = [];

// Rejects with the abort reason, or with a plain Error when the document cannot be read
// (malformed, encrypted, out of memory). The error never carries document content.
export async function extractPdf(bytes: Buffer, signal: AbortSignal): Promise<PdfText> {
  if (running >= MAX_WORKERS) await new Promise<void>((resolve) => waiting.push(resolve));
  else running++;
  try {
    signal.throwIfAborted();
    const result = await runWorker(bytes, signal);
    return {
      title: result.title?.replace(/\s+/g, ' ').trim().slice(0, 500) || null,
      text: result.text
        .replace(/[ \t\u00a0]+/g, ' ')
        .replace(/ ?\n ?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim(),
      truncated: result.truncated,
    };
  } finally {
    // Hand the slot to the next waiter, or give it back.
    const next = waiting.shift();
    if (next === undefined) running--;
    else next();
  }
}

function runWorker(bytes: Buffer, signal: AbortSignal): Promise<PdfText> {
  unpdf ??= pathToFileURL(createRequire(import.meta.url).resolve('unpdf')).href;
  // A copy with its own memory, so it can be transferred.
  const data = new Uint8Array(bytes);
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(SOURCE)}`), {
    workerData: { unpdf, bytes: data, maxPages: MAX_PAGES, maxChars: MAX_CHARS },
    transferList: [data.buffer],
    resourceLimits: { maxOldGenerationSizeMb: 256 },
    env: {},
    execArgv: [],
    stdout: true,
    stderr: true,
  });
  return new Promise<PdfText>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (m: PdfText) => resolve(m));
    worker.once('error', () => reject(new Error('The PDF could not be read')));
    worker.once('exit', () => reject(new Error('The PDF could not be read')));
    worker.once('exit', () => signal.removeEventListener('abort', onAbort));
  }).finally(() => void worker.terminate());
}
