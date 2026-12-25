import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';
import { type PageNetwork } from '../../src/capabilities/web/index.js';

export type PageHandler = (req: IncomingMessage, res: ServerResponse) => void;

export interface WebStub {
  // Sends every host name to the local server. Host names in `privateHosts` resolve to a private
  // address, which the network refuses like the production one.
  readonly network: PageNetwork;
  readonly requests: { host: string; path: string; headers: IncomingMessage['headers'] }[];
  // "host/path" → handler. Unknown paths answer 404, so robots.txt is absent unless set.
  readonly pages: Map<string, PageHandler>;
  readonly privateHosts: Set<string>;
  close(): Promise<void>;
}

export const html =
  (body: string, headers: Record<string, string> = {}, status = 200): PageHandler =>
  (_req, res) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(body);
  };

export const redirect =
  (location: string, status = 302): PageHandler =>
  (_req, res) => {
    res.writeHead(status, { location });
    res.end();
  };

export async function startWebStub(): Promise<WebStub> {
  const requests: WebStub['requests'] = [];
  const pages = new Map<string, PageHandler>();
  const privateHosts = new Set<string>();
  const server = createServer((req, res) => {
    const host = req.headers.host ?? '';
    const path = req.url ?? '/';
    requests.push({ host, path, headers: req.headers });
    const handler = pages.get(`${host}${path}`);
    if (handler !== undefined) return handler(req, res);
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('no');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    network: {
      resolve: (host) => Promise.resolve([{ address: privateHosts.has(host) ? '10.0.0.7' : '127.0.0.1', family: 4 }]),
      isAllowed: (address) => address === '127.0.0.1',
      port: () => port,
    },
    requests,
    pages,
    privateHosts,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// A minimal one-page PDF with the given text.
export function pdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
