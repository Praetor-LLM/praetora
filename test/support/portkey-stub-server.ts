import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, type Socket } from 'node:net';

// Local HTTP stand-in for Portkey's inference and admin APIs, built from the documented
// response shapes (OpenAI-compatible chat/embeddings; Portkey OpenAPI for admin). No network.
//
// Inference behaviour is selected by the provider slug in `model: "@<slug>/<model>"`:
//   ok | json          200 chat completion (JSON content for json)
//   truncated          200 chat completion cut off by the token cap (finish_reason length)
//   no-usage           200 without usage
//   hang               never responds (until the client aborts)
//   status-<code>      that HTTP status with a provider-style error body
//   portkey-<code>     that HTTP status with a Portkey-originated body ({status:"failure"})
//   retry-<code>       status with retry-after-ms: 1500
//   malformed          200 with an unexpected shape
//   huge               200 with a body larger than the client limit
//   not-json           200 with a non-JSON body
// With `stream: true` (chat), 200 responses are server-sent events instead:
//   ok                 three content chunks, a usage chunk, then [DONE]
//   cut                two content chunks, then the connection ends without [DONE]
//   garbage            one content chunk, then a non-JSON event
//   slow               one content chunk, then the rest only after `releaseStream()`
// Admin routes are answered by `adminHandler`, which tests replace per case.
export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

export type AdminHandler = (
  req: RecordedRequest,
  attempt: number,
) => { status: number; body?: unknown; headers?: Record<string, string> };

export interface PortkeyStub {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  adminHandler: AdminHandler;
  // TCP connections accepted so far (connection reuse checks).
  readonly connections: number;
  releaseStream(): void;
  close(): Promise<void>;
}

const LEAKY_ERROR_BODY = { error: { message: 'Incorrect API key provided: sk-test-fake-0000. Prompt: secret text' } };

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function sse(res: ServerResponse, events: unknown[], end = true): void {
  for (const e of events) res.write(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`);
  if (end) res.end();
}

const delta = (content: string) => ({
  id: 'chatcmpl-stub-stream',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});
const STREAM_USAGE = {
  id: 'chatcmpl-stub-stream',
  object: 'chat.completion.chunk',
  choices: [],
  usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
};

function chatBody(content: string, usage = true, finishReason = 'stop') {
  return {
    id: 'chatcmpl-stub-1',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }],
    ...(usage && {
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, prompt_tokens_details: { cached_tokens: 3 } },
    }),
  };
}

export async function startPortkeyStub(): Promise<PortkeyStub> {
  const requests: RecordedRequest[] = [];
  const adminAttempts = new Map<string, number>();
  const sockets = new Set<Socket>();
  const waiting: (() => void)[] = [];
  let connections = 0;
  const stub: PortkeyStub = {
    baseUrl: '',
    requests,
    adminHandler: () => ({ status: 200, body: {} }),
    get connections() {
      return connections;
    },
    releaseStream: () => {
      for (const fn of waiting.splice(0)) fn();
    },
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: raw === '' ? undefined : (JSON.parse(raw) as unknown),
      };
      requests.push(recorded);
      const path = recorded.url.split('?')[0]!;

      if (path === '/v1/chat/completions' || path === '/v1/embeddings') {
        const model = (recorded.body as { model?: string }).model ?? '';
        const slug = model.startsWith('@') ? model.slice(1, model.indexOf('/')) : '';
        const [kind, codeText] = slug.split('-') as [string, string | undefined];
        const code = Number(codeText);
        if (kind === 'hang') return;
        if (kind === 'status') return json(res, code, LEAKY_ERROR_BODY);
        if (kind === 'portkey') return json(res, code, { status: 'failure', message: 'Invalid API Key' });
        if (kind === 'retry') return json(res, code, LEAKY_ERROR_BODY, { 'retry-after-ms': '1500' });
        if (kind === 'malformed') return json(res, 200, { choices: 'nope', data: 'nope' });
        if (kind === 'not') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          return res.end('<html>oops</html>');
        }
        if (kind === 'huge') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(`{"pad":"${'x'.repeat(33 * 1024 * 1024)}"}`);
        }
        if ((recorded.body as { stream?: boolean }).stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          if (kind === 'cut') return sse(res, [delta('Hello'), delta(' from')]);
          if (kind === 'garbage') return sse(res, [delta('Hello'), 'not json']);
          if (kind === 'slow') {
            sse(res, [delta('Hello')], false);
            waiting.push(() => sse(res, [delta(' later'), STREAM_USAGE, '[DONE]']));
            return;
          }
          return sse(res, [delta('Hello'), delta(' from'), delta(' the stub'), STREAM_USAGE, '[DONE]']);
        }
        if (path === '/v1/embeddings') {
          const input = (recorded.body as { input: string[] }).input;
          // Out of order on purpose: clients must sort by index.
          const data = input
            .map((t, i) => ({ object: 'embedding', index: i, embedding: [t.length / 10, 0.5, -0.25] }))
            .reverse();
          return json(res, 200, {
            object: 'list',
            data,
            usage: { prompt_tokens: input.length * 2, total_tokens: input.length * 2 },
          });
        }
        // Output cut off by the token cap: text for plain requests, broken JSON for structured ones.
        if (kind === 'truncated') return json(res, 200, chatBody('{"ok":tr', true, 'length'));
        if (kind === 'json') return json(res, 200, chatBody('{"ok":true,"n":2}'));
        return json(res, 200, chatBody('Hello from the stub', kind !== 'no'));
      }

      const key = `${recorded.method} ${path}`;
      const attempt = (adminAttempts.get(key) ?? 0) + 1;
      adminAttempts.set(key, attempt);
      const answer = stub.adminHandler(recorded, attempt);
      return json(res, answer.status, answer.body ?? {}, answer.headers);
    });
  });
  server.on('connection', (s) => {
    connections++;
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  (stub as { baseUrl: string }).baseUrl = `http://127.0.0.1:${port}/v1`;
  return stub;
}
