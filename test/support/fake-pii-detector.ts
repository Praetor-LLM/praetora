import {
  type DetectedSpanResult,
  type DocumentAnalysisRequest,
  type DocumentPageResult,
  type PiiDetector,
  PiiDetectorError,
  type TextAnalysisRequest,
} from '../../src/data-plane/core/ports.js';
import { detectWithRules } from '../../src/data-plane/core/redaction/rules.js';

// Deterministic stand-in for the redactor sidecar (ADR 0029). Texts: the in-process rules plus
// names from FAKE_NAMES (PERSON). Documents: the base64 bytes are UTF-8 text, pages separated by
// form feeds; a page starting with "@conf=NN " reports that OCR confidence. Image mode returns a
// PNG-labelled placeholder image. Every call is recorded (types and sizes only).
export const FAKE_NAMES = ['Maria Fakename', 'Juan Ficticio'];

export class FakePiiDetector implements PiiDetector {
  readonly calls: { kind: 'texts' | 'document'; language: string; entities: readonly string[] }[] = [];
  private failure: PiiDetectorError | undefined;
  private hangs = false;

  failWith(kind: PiiDetectorError['kind'], reason = 'scripted'): void {
    this.failure = new PiiDetectorError(kind, reason);
  }

  reset(): void {
    this.failure = undefined;
    this.hangs = false;
    this.calls.length = 0;
  }

  hang(): void {
    this.hangs = true;
  }

  async analyzeTexts(request: TextAnalysisRequest, signal: AbortSignal): Promise<DetectedSpanResult[][]> {
    this.calls.push({ kind: 'texts', language: request.language, entities: request.entities });
    await this.gate(signal);
    return request.texts.map((t) => this.detect(t, request));
  }

  async analyzeDocument(request: DocumentAnalysisRequest, signal: AbortSignal): Promise<DocumentPageResult[]> {
    this.calls.push({ kind: 'document', language: request.language, entities: request.entities });
    await this.gate(signal);
    const pages = Buffer.from(request.data, 'base64').toString('utf8').split('\f');
    if (pages.length > request.maxPages) throw new PiiDetectorError('unsupported', 'too_many_pages');
    return pages.map((raw) => {
      const conf = /^@conf=(\d+) /.exec(raw);
      const text = conf === null ? raw : raw.slice(conf[0].length);
      const words = text.split(/\s+/).filter(Boolean).length;
      const spans = this.detect(text, request);
      return {
        confidence: words === 0 ? null : conf === null ? 95 : Number(conf[1]),
        words,
        spans,
        ...(request.mode === 'text'
          ? { text }
          : {
              image: {
                mediaType: 'image/png' as const,
                data: Buffer.from(`masked:${spans.length}`).toString('base64'),
              },
            }),
      };
    });
  }

  private detect(text: string, request: TextAnalysisRequest | DocumentAnalysisRequest): DetectedSpanResult[] {
    const spans: DetectedSpanResult[] = detectWithRules(text, request.entities);
    if (request.entities.includes('PERSON')) {
      for (const name of FAKE_NAMES) {
        for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
          spans.push({ type: 'PERSON', start: at, end: at + name.length, score: 0.85 });
        }
      }
    }
    for (const custom of request.customPatterns) {
      for (const m of text.matchAll(new RegExp(custom.pattern, 'g'))) {
        spans.push({ type: `CUSTOM_${custom.name}`, start: m.index, end: m.index + m[0].length, score: custom.score });
      }
    }
    return spans;
  }

  private async gate(signal: AbortSignal): Promise<void> {
    if (this.hangs) {
      await new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
      });
    }
    const failure = this.failure;
    if (failure !== undefined) throw failure;
  }
}
