import {
  AiError,
  type ContentPart,
  MAX_BINARY_PARTS,
  type RedactionDocumentMode,
  type RedactionLanguage,
  type RequestMessage,
  type TextGenerateInput,
} from '../../../ai/contracts/index.js';
import { type DocumentPageResult, type PiiDetector, PiiDetectorError } from '../ports.js';
import { PlaceholderMap } from './placeholder-map.js';
import { detectWithRules, ruleCovers } from './rules.js';

// Redaction of one request's caller-supplied content before routing (ADR 0029). Fails closed:
// every path that cannot finish redaction throws, and nothing partially redacted is returned.

export interface RedactionSettings {
  readonly entities: readonly string[];
  readonly language: RedactionLanguage;
  readonly documentMode: RedactionDocumentMode;
  readonly customPatterns: readonly { name: string; pattern: string; score: number }[];
  readonly restore: boolean;
}

export interface RedactorOptions {
  readonly scoreThreshold: number;
  // Pages whose mean OCR word confidence is below this are refused (0-100).
  readonly minOcrConfidence: number;
  readonly maxPages: number;
}

export interface RedactionOutcome {
  readonly engine: 'full' | 'rules';
  readonly map: PlaceholderMap;
  readonly input?: TextGenerateInput;
  readonly variables?: Readonly<Record<string, string>>;
}

export type RedactionTarget =
  | { readonly kind: 'chat'; readonly input: TextGenerateInput }
  | { readonly kind: 'variables'; readonly values: Readonly<Record<string, string>> };

const PLACEHOLDER_SHAPED = /\[\[[A-Z][A-Z0-9_]*?_\d{1,6}\]\]/;

export class Redactor {
  constructor(
    private readonly detector: PiiDetector | undefined,
    private readonly options: RedactorOptions,
  ) {}

  async redact(target: RedactionTarget, settings: RedactionSettings, signal: AbortSignal): Promise<RedactionOutcome> {
    const map = new PlaceholderMap();
    const texts = target.kind === 'chat' ? chatTexts(target.input.messages) : Object.values(target.values);
    if (settings.restore && texts.some((t) => PLACEHOLDER_SHAPED.test(t))) {
      // A caller-written placeholder could make restore insert a value where the caller chose.
      throw new AiError('redaction_unsupported', 'The input already contains placeholder tokens such as [[EMAIL_1]]');
    }
    const binary = target.kind === 'chat' ? binaryParts(target.input.messages) : 0;
    const { spans, engine } = await this.detectTexts(texts, settings, binary > 0, signal);

    if (target.kind === 'variables') {
      const keys = Object.keys(target.values);
      const variables = Object.fromEntries(keys.map((k, i) => [k, map.replace(texts[i]!, spans[i]!)]));
      return { engine, map, variables };
    }

    let index = 0;
    let documentNumber = 0;
    let outputBinary = 0;
    const messages: RequestMessage[] = [];
    for (const message of target.input.messages) {
      if (typeof message.content === 'string') {
        messages.push({ ...message, content: map.replace(message.content, spans[index++]!) });
        continue;
      }
      const parts: ContentPart[] = [];
      for (const part of message.content) {
        if (part.type === 'text') {
          parts.push({ type: 'text', text: map.replace(part.text, spans[index++]!) });
          continue;
        }
        documentNumber++;
        const pages = await this.analyzeDocument(part.mediaType, part.data, settings, signal);
        for (const [p, page] of pages.entries()) {
          const label = `[${part.type === 'image' ? 'Image' : 'Document'} ${documentNumber}, page ${p + 1} of ${pages.length}`;
          if (settings.documentMode === 'image') {
            for (const span of page.spans) map.countMasked(span.type);
            outputBinary++;
            parts.push({ type: 'image', mediaType: 'image/png', data: page.image!.data });
          } else if (page.text === undefined || page.text.trim() === '') {
            parts.push({ type: 'text', text: `${label}: no readable text]` });
          } else {
            parts.push({
              type: 'text',
              text: `${label}, redacted text recognized by OCR]\n${map.replace(page.text, page.spans)}`,
            });
          }
        }
      }
      messages.push({ ...message, content: parts });
    }
    if (outputBinary > MAX_BINARY_PARTS) {
      throw new AiError(
        'redaction_unsupported',
        `Image-mode redaction produced ${outputBinary} page images; at most ${MAX_BINARY_PARTS} are allowed`,
      );
    }
    return { engine, map, input: { ...target.input, messages } };
  }

  private async detectTexts(
    texts: readonly string[],
    settings: RedactionSettings,
    hasBinary: boolean,
    signal: AbortSignal,
  ): Promise<{
    spans: (readonly { type: string; start: number; end: number; score: number }[])[];
    engine: 'full' | 'rules';
  }> {
    const fallback = () => {
      const ruleTypes = settings.entities.every((t) => ruleCovers(t));
      if (!ruleTypes || settings.customPatterns.length > 0 || hasBinary) return undefined;
      return { spans: texts.map((t) => detectWithRules(t, settings.entities)), engine: 'rules' as const };
    };
    if (this.detector === undefined) {
      const rules = fallback();
      if (rules !== undefined) return rules;
      throw new AiError(
        'redaction_unsupported',
        'This deployment has no PII detection service; only rule-based types can be redacted, without documents or custom patterns',
      );
    }
    if (texts.length === 0) return { spans: [], engine: 'full' };
    try {
      const spans = await this.detector.analyzeTexts({ ...this.analysis(settings), texts }, signal);
      if (spans.length !== texts.length) throw new PiiDetectorError('failed', 'result count mismatch');
      return { spans, engine: 'full' };
    } catch (err: unknown) {
      if (signal.aborted) throw err;
      if (err instanceof PiiDetectorError && err.kind === 'unavailable') {
        const rules = fallback();
        if (rules !== undefined) return rules;
      }
      throw detectorFailure(err);
    }
  }

  private async analyzeDocument(
    mediaType: string,
    data: string,
    settings: RedactionSettings,
    signal: AbortSignal,
  ): Promise<DocumentPageResult[]> {
    if (this.detector === undefined) {
      throw new AiError(
        'redaction_unsupported',
        'This deployment has no PII detection service for images or documents',
      );
    }
    let pages: DocumentPageResult[];
    try {
      pages = await this.detector.analyzeDocument(
        { ...this.analysis(settings), mediaType, data, mode: settings.documentMode, maxPages: this.options.maxPages },
        signal,
      );
    } catch (err: unknown) {
      if (signal.aborted) throw err;
      throw detectorFailure(err);
    }
    for (const page of pages) {
      if (page.confidence !== null && page.confidence < this.options.minOcrConfidence) {
        throw new AiError(
          'redaction_unsupported',
          'A page could not be read reliably enough to redact (low OCR confidence); send a clearer scan',
        );
      }
      if (settings.documentMode === 'image' && (page.words === 0 || page.image === undefined)) {
        // Nothing was read, so nothing was checked: the page could still show PII.
        throw new AiError(
          'redaction_unsupported',
          'A page has no readable text, so image-mode redaction cannot check it',
        );
      }
      if (settings.documentMode === 'text' && page.words > 0 && page.text === undefined) {
        throw new AiError('redaction_failed', 'The PII detector returned an incomplete result');
      }
    }
    return pages;
  }

  private analysis(settings: RedactionSettings) {
    return {
      language: settings.language,
      entities: settings.entities.filter((e) => !e.startsWith('CUSTOM_')),
      customPatterns: settings.customPatterns,
      scoreThreshold: this.options.scoreThreshold,
    };
  }
}

function chatTexts(messages: readonly RequestMessage[]): string[] {
  return messages.flatMap((m) =>
    typeof m.content === 'string' ? [m.content] : m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])),
  );
}

function binaryParts(messages: readonly RequestMessage[]): number {
  return messages.reduce(
    (n, m) => n + (typeof m.content === 'string' ? 0 : m.content.filter((p) => p.type !== 'text').length),
    0,
  );
}

function detectorFailure(err: unknown): AiError {
  if (err instanceof AiError) return err;
  if (err instanceof PiiDetectorError) {
    if (err.kind === 'unsupported') {
      const why: Record<string, string> = {
        unsupported_language: 'The PII detector does not support this language',
        unreadable_document: 'An image or document could not be read for redaction',
        too_many_pages: 'A document has more pages than redaction allows',
        invalid_pattern: 'A custom redaction pattern is not valid; fix the redaction policy',
        payload_too_large: 'An image or document is too large for redaction',
      };
      return new AiError('redaction_unsupported', why[err.reason] ?? 'The content cannot be redacted', { cause: err });
    }
    return new AiError('redaction_failed', 'PII detection failed; nothing was sent to the model', { cause: err });
  }
  return new AiError('redaction_failed', 'PII detection failed; nothing was sent to the model', { cause: err });
}
