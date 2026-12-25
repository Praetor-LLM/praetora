import { type FastifyReply, type FastifyRequest } from 'fastify';
import { type AdminConfig } from '../config/index.js';

export function sessionCookieName(cfg: Pick<AdminConfig, 'cookieSecure'>): string {
  // __Host- cookies must be Secure, host-only and Path=/, so no subdomain can set or read them.
  return cfg.cookieSecure ? '__Host-praetor_admin' : 'praetor_admin';
}

export function readCookie(req: Pick<FastifyRequest, 'headers'>, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function setSessionCookie(res: FastifyReply, cfg: AdminConfig, token: string, maxAgeMs: number): void {
  // Fastify accumulates repeated Set-Cookie headers.
  void res.header(
    'set-cookie',
    [
      `${sessionCookieName(cfg)}=${token}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
      ...(cfg.cookieSecure ? ['Secure'] : []),
    ].join('; '),
  );
}

export function clearSessionCookie(res: FastifyReply, cfg: AdminConfig): void {
  setSessionCookie(res, cfg, '', 0);
}
