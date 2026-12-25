import { type AIUsage, type ProviderAttemptSummary, type RedactionSummary } from '../../ai/contracts/index.js';

// Streaming contract for POST /v1/ai/stream (ADR 0023, docs/contracts/openapi.json).
//
// Server-sent events, `content-type: text/event-stream`. Each event is
//   event: <type>\n data: <one-line JSON>\n\n
// in this order: exactly one `start`, zero or more `delta`, then exactly one `done` or `error`.
// Retries and fallbacks happen only before the first `delta`; after it, a failure ends the stream
// with `error`. Errors before `start` are ordinary JSON error responses with the HTTP status of
// the error code, never a stream.
export const STREAM_EVENT_VERSION = 1;

export interface StreamStartEvent {
  readonly type: 'start';
  readonly v: typeof STREAM_EVENT_VERSION;
  readonly requestId: string;
  readonly correlationId: string;
  readonly capability: { readonly id: string; readonly version: number };
  readonly model: { readonly id: string; readonly provider: string };
  readonly prompt?: { readonly name: string; readonly version: number };
}

export interface StreamDeltaEvent {
  readonly type: 'delta';
  readonly text: string;
}

export interface StreamDoneEvent {
  readonly type: 'done';
  readonly usage: AIUsage;
  readonly attempts: readonly ProviderAttemptSummary[];
  // Present when PII was redacted before the gateway (ADR 0029): counts by type only.
  readonly redaction?: RedactionSummary;
}

export interface StreamErrorEvent {
  readonly type: 'error';
  // Same codes and fields as the JSON error envelope (`ai_<code>`).
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
    readonly correlationId: string;
  };
}

export type StreamEvent = StreamStartEvent | StreamDeltaEvent | StreamDoneEvent | StreamErrorEvent;

export function encodeStreamEvent(event: StreamEvent): string {
  const { type, ...data } = event;
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
