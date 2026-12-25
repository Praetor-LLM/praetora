import { Body, Controller, ForbiddenException, HttpCode, Post, Res } from '@nestjs/common';
import { type FastifyReply } from 'fastify';
import { type ApiErrorPayload } from '../common/http/api-error.js';
import { clientDisconnectSignal } from '../common/http/client-disconnect.js';
import { sendEventStream, toHttpError } from '../data-plane/index.js';
import { Ctx, type RequestContext, RequireScopes } from '../platform-auth/index.js';
import { AiService } from './ai.service.js';
import { type AIResponse } from './contracts/index.js';

const CONSOLE_ONLY: ApiErrorPayload = {
  code: 'forbidden',
  message: 'The playground is for console users; products call POST /v1/ai/invoke',
};

// POST /v1/playground/invoke and /stream: the console Playground (ADR 0021, ADR 0023). The data
// plane accepts product API keys only, so console users run the same engine through the control
// plane, with their console session and the product header. Usage and quotas apply as for any
// request.
@Controller('playground')
export class PlaygroundController {
  constructor(private readonly ai: AiService) {}

  @Post('invoke')
  @HttpCode(200)
  @RequireScopes('ai:invoke')
  async invoke(
    @Ctx() ctx: RequestContext,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AIResponse> {
    if (ctx.principal.kind !== 'console_user') throw new ForbiddenException(CONSOLE_ONLY);
    try {
      return await this.ai.invoke(ctx, body, clientDisconnectSignal(reply));
    } catch (err: unknown) {
      throw toHttpError(err);
    }
  }

  // Server-sent events, the same as POST /v1/ai/stream. Errors before the first event are JSON.
  @Post('stream')
  @RequireScopes('ai:invoke')
  async stream(@Ctx() ctx: RequestContext, @Body() body: unknown, @Res() reply: FastifyReply): Promise<void> {
    if (ctx.principal.kind !== 'console_user') throw new ForbiddenException(CONSOLE_ONLY);
    const signal = clientDisconnectSignal(reply);
    let session;
    try {
      session = await this.ai.stream(ctx, body, signal);
    } catch (err: unknown) {
      throw toHttpError(err);
    }
    await sendEventStream(reply, session, signal);
  }
}
