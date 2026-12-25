import { type FastifyReply } from 'fastify';

// Aborts when the client goes away before the response has been fully written, so gateway calls
// and other work for an abandoned request stop.
export function clientDisconnectSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}
