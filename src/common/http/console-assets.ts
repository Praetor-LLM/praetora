import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { type FastifyReply, type FastifyRequest } from 'fastify';

// The built web console: console/dist at the repository root and in the image
// (src/common/http and dist/common/http are both three levels below it).
export const CONSOLE_DIST = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'console', 'dist');

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

// The console loads nothing from other origins and has no inline scripts (ADR 0034). `data:`
// images are allowed for generated graphics.
export const CONSOLE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

interface Asset {
  readonly body: Buffer;
  readonly type: string;
  readonly cacheControl: string;
}

function readAssets(dir: string): ReadonlyMap<string, Asset> {
  const assets = new Map<string, Asset>();
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry: Dirent) => entry.isFile());
  for (const file of files) {
    const path = join(file.parentPath, file.name);
    const url = `/${relative(dir, path).split(sep).join('/')}`;
    assets.set(url, {
      body: readFileSync(path),
      type: CONTENT_TYPES[extname(file.name)] ?? 'application/octet-stream',
      // Vite puts a content hash in every name under assets/, so those never change.
      cacheControl: url.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
  }
  return assets;
}

// Serves the console from the API's own origin (ADR 0034). Files are read once at startup and
// only those exact paths are served, so a request can never reach the filesystem. The console uses
// hash routing, so unknown paths stay 404 and the API's own routes are untouched. Returns false,
// serving nothing, when the console has not been built.
export function serveConsole(app: NestFastifyApplication, dir: string = CONSOLE_DIST): boolean {
  if (!existsSync(join(dir, 'index.html'))) return false;
  const assets = readAssets(dir);
  const send = (path: string, reply: FastifyReply) => {
    const asset = assets.get(path);
    if (asset === undefined) {
      reply.callNotFound();
      return reply;
    }
    return reply
      .header('Content-Security-Policy', CONSOLE_CSP)
      .header('Cache-Control', asset.cacheControl)
      .type(asset.type)
      .send(asset.body);
  };

  const server = app.getHttpAdapter().getInstance();
  server.get('/', (_req: FastifyRequest, reply: FastifyReply) => send('/index.html', reply));
  // One route for all hashed files, so metrics labelled by route do not change with every build.
  server.get('/assets/*', (req: FastifyRequest, reply: FastifyReply) => send(req.url.split('?', 1)[0]!, reply));
  for (const path of assets.keys()) {
    if (!path.startsWith('/assets/')) {
      server.get(path, (_req: FastifyRequest, reply: FastifyReply) => send(path, reply));
    }
  }
  return true;
}
