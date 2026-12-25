import { z } from 'zod';
import { type Secret } from '../../config/index.js';
import {
  type DetectedSpanResult,
  type DocumentAnalysisRequest,
  type DocumentPageResult,
  type PiiDetector,
  PiiDetectorError,
  type TextAnalysisRequest,
} from '../core/ports.js';

// PiiDetector over the redactor sidecar (ADR 0029, docker/redactor): Presidio and Tesseract behind
// a small JSON API on the private network. Sends caller content to that service only. Responses
// are validated; error bodies are a code, never input.

export interface RedactorSidecarOptions {
  readonly baseUrl: string;
  readonly token: Secret | undefined;
  readonly timeoutMs: number;
  readonly fetch?: typeof fetch;
}

const span = z.object({
  type: z.string().max(64),
  start: z.number().int().min(0),
  end: z.number().int().min(0),
  score: z.number(),
});
const textsResponse = z.object({ results: z.array(z.array(span)) });
const documentResponse = z.object({
  pages: z.array(
    z.object({
      confidence: z.number().nullable(),
      words: z.number().int().min(0),
      spans: z.array(span),
      text: z.string().optional(),
      image: z.object({ mediaType: z.literal('image/png'), data: z.string() }).optional(),
    }),
  ),
});
const errorBody = z.object({ error: z.string().max(64) });

export class RedactorSidecarClient implements PiiDetector {
  private readonly fetch: typeof fetch;

  constructor(private readonly options: RedactorSidecarOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  async analyzeTexts(request: TextAnalysisRequest, signal: AbortSignal): Promise<DetectedSpanResult[][]> {
    const body = await this.post('/v1/texts/analyze', request, signal);
    const parsed = textsResponse.safeParse(body);
    if (!parsed.success) throw new PiiDetectorError('failed', 'malformed_response');
    return parsed.data.results;
  }

  async analyzeDocument(request: DocumentAnalysisRequest, signal: AbortSignal): Promise<DocumentPageResult[]> {
    const body = await this.post('/v1/documents/analyze', request, signal);
    const parsed = documentResponse.safeParse(body);
    if (!parsed.success) throw new PiiDetectorError('failed', 'malformed_response');
    return parsed.data.pages;
  }

  private async post(path: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetch(`${this.options.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.options.token !== undefined && { authorization: `Bearer ${this.options.token.reveal()}` }),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs)]),
      });
    } catch {
      if (signal.aborted) throw signal.reason;
      // Network failure or our own timeout: the service is unavailable.
      throw new PiiDetectorError('unavailable', 'unreachable');
    }
    const json: unknown = await response.json().catch(() => undefined);
    if (response.ok) return json;
    const code = errorBody.safeParse(json).data?.error ?? `status_${response.status}`;
    if (response.status === 422 || response.status === 413) throw new PiiDetectorError('unsupported', code);
    if (response.status === 503) throw new PiiDetectorError('failed', code);
    // 400 (our request is malformed) is a bug, not an outage: no rule fallback.
    if (response.status === 400) throw new PiiDetectorError('failed', code);
    throw new PiiDetectorError('unavailable', code);
  }
}
