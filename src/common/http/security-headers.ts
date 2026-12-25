import { type FastifyReply } from 'fastify';

// Baseline response headers for an API that is also called by the web console (ADR 0020).
// Admin responses are never cached: they carry account and session data.
export function applySecurityHeaders(url: string, reply: FastifyReply): void {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Cross-Origin-Resource-Policy', 'same-origin');
  if (url.startsWith('/v1/admin/')) {
    reply.header('Cache-Control', 'no-store');
    reply.header('Pragma', 'no-cache');
  }
}
