import { platformMetrics } from '../../observability/telemetry/telemetry.js';
import type { StageTimer } from '../core/stage-timer.js';
import { once } from 'node:events';
import { type OutgoingHttpHeaders } from 'node:http';
import { type FastifyReply } from 'fastify';
import { encodeStreamEvent } from '../contracts/stream-events.js';
import { type StreamSession } from '../core/inference-engine.js';

// Writes a stream session as server-sent events (docs/contracts/openapi.json, StreamEvent). Used by
// POST /v1/ai/stream and the console's POST /v1/playground/stream, so both send the same events.
// Call it only once the session exists: errors before that are ordinary JSON error responses.
export async function sendEventStream(
  reply: FastifyReply,
  session: StreamSession,
  signal: AbortSignal,
  timer?: StageTimer,
): Promise<'done' | 'error' | 'cancelled'> {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    ...definedHeaders(reply.getHeaders()),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    // Ask buffering proxies to pass events through as they are written.
    'x-accel-buffering': 'no',
  });
  const write = async (chunk: string): Promise<void> => {
    if (raw.write(chunk)) return;
    // Backpressure: wait for the client to read (or leave) before pulling more from upstream.
    await Promise.race([once(raw, 'drain'), once(raw, 'close')]);
  };
  let first = true;
  let terminal: 'done' | 'error' | 'cancelled' | undefined;
  let tokens: number | undefined;
  try {
    await write(encodeStreamEvent(session.start));
    for await (const event of session.events) {
      if (signal.aborted || raw.destroyed) break;
      if (timer && first && event.type === 'delta' && event.text.length > 0) {
        first = false;
        platformMetrics.firstText(timer.elapsedMs());
      }
      await write(encodeStreamEvent(event));
      if (event.type === 'done') {
        terminal = 'done';
        tokens = event.usage.outputTokens;
      } else if (event.type === 'error') terminal = 'error';
    }
  } finally {
    // Breaking out of the loop closes the engine's stream, which records the request.
    if (signal.aborted || raw.destroyed) terminal = 'cancelled';
    if (timer) platformMetrics.streamEnd(terminal ?? 'error', timer.elapsedMs(), tokens);
    raw.end();
  }
  return terminal ?? 'error';
}

function definedHeaders(headers: Record<string, unknown>): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string' || typeof value === 'number' || Array.isArray(value)) {
      out[name] = value as string | number | string[];
    }
  }
  return out;
}
