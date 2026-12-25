import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { loadConfig } from '../../config/index.js';
import { startTelemetry } from './otel-sdk.js';
import { platformMetrics, withSpan } from './telemetry.js';

it('runs without a collector when no endpoint is set', async () => {
  const handle = startTelemetry(loadConfig({ NODE_ENV: 'test' }));
  await handle.shutdown();
});

it('sends runtime metrics and traces to a separate OTLP/HTTP receiver without exporting credentials', async () => {
  const paths = new Set<string>();
  const payloads: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      paths.add(req.url!);
      payloads.push(Buffer.concat(chunks).toString());
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing loopback port');
  try {
    const handle = startTelemetry(
      loadConfig({
        NODE_ENV: 'test',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:' + addr.port + '/',
        OTEL_EXPORTER_OTLP_HEADERS: 'authorization=private-otel-value',
      }),
    );
    try {
      await withSpan('test.export', {}, async () => {
        platformMetrics.firstText(4);
        await Promise.resolve();
      });
    } finally {
      await handle.shutdown();
    }
    expect(paths).toEqual(new Set(['/v1/traces', '/v1/metrics']));
    const exported = payloads.join('');
    for (const name of [
      'process.memory',
      'process.cpu.time',
      'ai.stream.first_text',
      'test.export',
      'service.instance.id',
    ])
      expect(exported).toContain(name);
    expect(exported).not.toContain('private-otel-value');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
