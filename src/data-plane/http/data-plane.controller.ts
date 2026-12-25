import { platformMetrics, withSpan, setSpanAttributes } from '../../observability/telemetry/telemetry.js';
import { Body, Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { type AIResponse } from '../../ai/contracts/index.js';
import { DataPlaneRouteMarker } from '../../common/auth/data-plane-route.decorator.js';
import { clientDisconnectSignal } from '../../common/http/client-disconnect.js';
import { InferenceEngine } from '../core/inference-engine.js';
import { StageTimer } from '../core/stage-timer.js';
import { DataPlaneAccess } from './data-plane-access.js';
import { toHttpError } from './data-plane-errors.js';
import { sendEventStream } from './event-stream.js';

// The public live path, /v1/ai/* (ADR 0023, docs/contracts/openapi.json). Authenticates against
// policy snapshots, runs the inference engine, and reports per-stage timing in Server-Timing.
@Controller('ai')
@DataPlaneRouteMarker()
export class DataPlaneController {
  constructor(
    @Inject(InferenceEngine) private readonly engine: InferenceEngine,
    private readonly access: DataPlaneAccess,
  ) {}

  @Post('invoke')
  @HttpCode(200)
  async invoke(
    @Req() req: FastifyRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AIResponse> {
    const timer = new StageTimer();
    platformMetrics.active('invoke', 1);
    let outcome = 'success';
    try {
      const { context, scope } = await this.access.authorize(req, timer);
      // The gateway call stops if the client disconnects.
      return await this.engine.invoke(context, scope, body, clientDisconnectSignal(reply), timer);
    } catch (err: unknown) {
      outcome = outcomeOf(err);
      throw toHttpError(err);
    } finally {
      platformMetrics.active('invoke', -1);
      void reply.header('server-timing', timer.serverTiming());
      timer.report('invoke', outcome);
    }
  }

  // Server-sent events (docs/contracts/openapi.json, StreamEvent). Errors before the first event
  // are ordinary JSON error responses; after it they end the stream with an `error` event.
  @Post('stream')
  async stream(@Req() req: FastifyRequest, @Body() body: unknown, @Res() reply: FastifyReply): Promise<void> {
    const timer = new StageTimer();
    platformMetrics.active('stream', 1);
    try {
      await withSpan(
        'ai.stream',
        {},
        async (span) => {
          const signal = clientDisconnectSignal(reply);
          let session;
          try {
            const { context, scope } = await this.access.authorize(req, timer);
            session = await this.engine.stream(context, scope, body, signal, timer);
          } catch (err: unknown) {
            void reply.header('server-timing', timer.serverTiming());
            timer.report('stream', outcomeOf(err));
            throw toHttpError(err);
          }

          // Time to first byte is the overhead that matters for streams.
          void reply.header('server-timing', timer.serverTiming());
          timer.report('stream', 'success');
          const { requestId, correlationId, model, capability } = session.start;
          setSpanAttributes(span, {
            'ai.request_id': requestId,
            'ai.correlation_id': correlationId,
            'ai.model': model.id,
            'ai.provider': model.provider,
            'ai.capability': capability.id,
          });
          const outcome = await sendEventStream(reply, session, signal, timer);
          setSpanAttributes(span, { 'ai.outcome': outcome });
          return outcome;
        },
        (outcome) => outcome === 'error',
      );
    } finally {
      platformMetrics.active('stream', -1);
    }
  }
}

function outcomeOf(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : 'error';
}
