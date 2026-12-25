import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { type Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { isFetchableUrl, isPublicAddress } from './address-policy.js';

export interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

// How the fetcher reaches the network. Production always uses PUBLIC_NETWORK: there is no
// configuration that loosens it. Tests replace it to reach a local server.
export interface PageNetwork {
  resolve(hostname: string): Promise<readonly ResolvedAddress[]>;
  isAllowed(address: string): boolean;
  port(url: URL): number;
}

export const PAGE_NETWORK = Symbol('PAGE_NETWORK');

export const PUBLIC_NETWORK: PageNetwork = {
  resolve: (hostname) => lookup(hostname, { all: true, verbatim: true }),
  isAllowed: isPublicAddress,
  port: (url) => (url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80),
};

export type TransportErrorKind = 'blocked' | 'unreachable' | 'too_large';

// Carries a kind only: never the URL or anything the remote server sent.
export class TransportError extends Error {
  constructor(
    readonly kind: TransportErrorKind,
    options?: { cause?: unknown },
  ) {
    super(`Page request failed: ${kind}`, options);
    this.name = 'TransportError';
  }
}

export interface PageRequest {
  readonly url: URL;
  readonly userAgent: string;
  readonly accept: string;
  // Limit on the body, both as received and decompressed.
  readonly maxBytes: number;
  // Over the limit: keep what fits instead of failing (robots.txt).
  readonly truncate?: boolean;
  // Decides from the status and headers whether the body is worth downloading.
  readonly wantBody: (status: number, headers: IncomingHttpHeaders) => boolean;
}

export interface PageResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer | null;
}

// One GET, no redirects, no cookies, no credentials, no proxy, no connection reuse. The name is
// resolved once, every address it has must be public, and the socket connects to exactly those
// addresses, so a DNS answer that changes afterwards (rebinding) has no effect.
export async function fetchOnce(
  network: PageNetwork,
  request: PageRequest,
  signal: AbortSignal,
): Promise<PageResponse> {
  signal.throwIfAborted();
  const { url } = request;
  if (!isFetchableUrl(url)) throw new TransportError('blocked');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await resolvePublic(network, hostname, signal);

  const pinned: LookupFunction = (_host, options, callback) => {
    if (options.all === true) callback(null, [...addresses]);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  };
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      {
        protocol: url.protocol,
        hostname,
        port: network.port(url),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        agent: false,
        lookup: pinned,
        signal,
        headers: {
          host: url.host,
          'user-agent': request.userAgent,
          accept: request.accept,
          'accept-encoding': 'gzip, deflate, br',
          connection: 'close',
        },
        ...(url.protocol === 'https:' && isIP(hostname) === 0 && { servername: hostname }),
      },
      resolve,
    );
    req.on('error', (err) => reject(failure(err, signal)));
    req.on('socket', (socket) => {
      // Backstop for the pinned lookup: the peer must be one of the checked addresses.
      socket.once('connect', () => {
        const peer = socket.remoteAddress;
        if (peer === undefined || !network.isAllowed(peer)) req.destroy(new TransportError('blocked'));
      });
    });
    req.end();
  });

  const status = response.statusCode ?? 0;
  if (!request.wantBody(status, response.headers)) {
    response.on('error', () => undefined);
    response.destroy();
    return { status, headers: response.headers, body: null };
  }
  return { status, headers: response.headers, body: await readBody(response, request, signal) };
}

async function resolvePublic(
  network: PageNetwork,
  hostname: string,
  signal: AbortSignal,
): Promise<readonly ResolvedAddress[]> {
  const literal = isIP(hostname);
  let addresses: readonly ResolvedAddress[];
  if (literal !== 0) {
    addresses = [{ address: hostname, family: literal }];
  } else {
    try {
      // The system resolver cannot be cancelled; stop waiting for it instead.
      addresses = await abortable(network.resolve(hostname), signal);
    } catch (err: unknown) {
      throw failure(err, signal);
    }
  }
  if (addresses.length === 0) throw new TransportError('unreachable');
  // One private address among public ones is enough to refuse the host.
  if (!addresses.every((a) => network.isAllowed(a.address))) throw new TransportError('blocked');
  return addresses;
}

async function readBody(response: IncomingMessage, request: PageRequest, signal: AbortSignal): Promise<Buffer> {
  const declared = Number(response.headers['content-length']);
  const { maxBytes } = request;
  if (request.truncate !== true && Number.isFinite(declared) && declared > maxBytes) {
    response.on('error', () => undefined);
    response.destroy();
    throw new TransportError('too_large');
  }
  const stream = decoded(response);
  const chunks: Buffer[] = [];
  let size = 0;
  let received = 0;
  response.on('data', (chunk: Buffer) => {
    received += chunk.byteLength;
    if (received > maxBytes && request.truncate !== true) stream.destroy(new TransportError('too_large'));
  });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        if (request.truncate !== true) throw new TransportError('too_large');
        chunks.push(chunk.subarray(0, chunk.byteLength - (size - maxBytes)));
        break;
      }
      chunks.push(chunk);
    }
  } catch (err: unknown) {
    throw failure(err, signal);
  } finally {
    response.on('error', () => undefined);
    response.destroy();
    stream.destroy();
  }
  return Buffer.concat(chunks);
}

// Servers may compress whatever was asked for. Decompression is streamed, so the size limit also
// stops a compression bomb.
function decoded(response: IncomingMessage): Readable {
  const encoding = (response.headers['content-encoding'] ?? '').trim().toLowerCase();
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip()
      : encoding === 'br'
        ? createBrotliDecompress()
        : encoding === 'deflate'
          ? createInflate()
          : undefined;
  if (decoder === undefined) return response;
  response.on('error', (err) => decoder.destroy(err));
  response.on('aborted', () => decoder.destroy(new TransportError('unreachable')));
  return response.pipe(decoder);
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function failure(err: unknown, signal: AbortSignal): Error {
  if (signal.aborted) return signal.reason as Error;
  return err instanceof TransportError ? err : new TransportError('unreachable', { cause: err });
}
