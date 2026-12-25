// A stand-in for the OpenAI API, for the smoke test only. It keeps what it received so the test can
// check which key and text left the platform. Every value it sees is synthetic.
import { createServer } from 'node:http';

const received = [];

createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/received') return json(200, received);
    if (!req.url.endsWith('/chat/completions')) return json(404, { error: { message: 'not found' } });
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    received.push({ authorization: req.headers.authorization, messages: body.messages });
    json(200, {
      id: 'chatcmpl-smoke',
      object: 'chat.completion',
      created: 0,
      model: body.model,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'smoke reply' } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
  });
}).listen(4100);
