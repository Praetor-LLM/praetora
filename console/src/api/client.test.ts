import { describe, expect, it, vi } from 'vitest';
import { AdminClient } from './admin';
import { ApiError, claimsToHeaders, fetchHealth, invalidClaims } from './client';
import { ConsoleApi } from './console-api';

function fakeFetch(status: number, body: unknown) {
  return vi.fn<typeof fetch>(() =>
    Promise.resolve(
      new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  );
}

describe('ConsoleApi', () => {
  it('calls tenant routes with the session, the product header and tenant claims, never an API key', async () => {
    const f = fakeFetch(200, { ok: true });
    const admin = new AdminClient(f);
    admin.csrf = 'csrf-1';
    const api = new ConsoleApi(admin, 'acme-app', {
      customerTenantId: 'acme',
      resourceType: 'collection',
      resourceId: 'c-1',
      actorId: 'spoofed',
    });
    await api.request('GET', '/v1/context');
    await api.request('POST', '/v1/credentials', { provider: 'openai' });
    const [url, get] = f.mock.calls[0]!;
    const getHeaders = get!.headers as Record<string, string>;
    expect(url).toBe('/v1/context');
    expect(getHeaders['x-praetor-admin']).toBe('1');
    expect(getHeaders['x-praetor-product']).toBe('acme-app');
    expect(getHeaders['x-customer-tenant-id']).toBe('acme');
    expect(getHeaders['x-resource-type']).toBe('collection');
    // The platform sets the actor from the signed-in user; the console never claims one.
    expect(getHeaders['x-actor-id']).toBeUndefined();
    expect(getHeaders['Authorization']).toBeUndefined();
    expect(getHeaders['x-csrf-token']).toBeUndefined();
    expect(get!.credentials).toBe('same-origin');
    const postHeaders = f.mock.calls[1]![1]!.headers as Record<string, string>;
    expect(postHeaders['x-csrf-token']).toBe('csrf-1');
  });

  it('keeps the product when switching tenant context', async () => {
    const f = fakeFetch(200, {});
    await new ConsoleApi(new AdminClient(f), 'p1', { customerTenantId: 'a' })
      .withClaims({ customerTenantId: 'b' })
      .request('GET', '/v1/jobs');
    const headers = f.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers['x-praetor-product']).toBe('p1');
    expect(headers['x-customer-tenant-id']).toBe('b');
  });

  it('refuses admin routes and other origins', async () => {
    const f = fakeFetch(200, {});
    const api = new ConsoleApi(new AdminClient(f), 'p1');
    await expect(api.request('GET', '/v1/admin/admins')).rejects.toThrow();
    await expect(api.request('GET', 'https://evil.example/v1/context')).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  });

  it('parses the platform error envelope', async () => {
    const f = fakeFetch(403, {
      error: {
        code: 'product_access_denied',
        message: 'You do not have access to this product console',
        correlationId: 'c1',
      },
    });
    const err = (await new ConsoleApi(new AdminClient(f), 'p1')
      .request('GET', '/v1/context')
      .catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('product_access_denied');
    expect(err.correlationId).toBe('c1');
  });

  it('streams server-sent events split across chunks, with the same headers as requests', async () => {
    const enc = new TextEncoder();
    const chunks = [
      'event: start\ndata: {"requestId":"r1"}\n\nevent: del',
      'ta\ndata: {"text":"Hel"}\n\n: keep-alive\n\nevent: delta\r\ndata: {"text":"lo"}\r\n\r\n',
      'event: done\ndata: {"usage":{"source":"unavailable"}}\n\n',
    ];
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(c) {
              for (const chunk of chunks) c.enqueue(enc.encode(chunk));
              c.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      ),
    );
    const admin = new AdminClient(f);
    admin.csrf = 'csrf-1';
    const events: [string, unknown][] = [];
    await new ConsoleApi(admin, 'p1', { customerTenantId: 'acme' }).stream(
      '/v1/playground/stream',
      { capability: 'text.generate' },
      (type, data) => events.push([type, data]),
    );
    expect(events).toEqual([
      ['start', { requestId: 'r1' }],
      ['delta', { text: 'Hel' }],
      ['delta', { text: 'lo' }],
      ['done', { usage: { source: 'unavailable' } }],
    ]);
    const headers = f.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers['Accept']).toBe('text/event-stream');
    expect(headers['x-praetor-product']).toBe('p1');
    expect(headers['x-customer-tenant-id']).toBe('acme');
    expect(headers['x-csrf-token']).toBe('csrf-1');
    expect(headers['Authorization']).toBeUndefined();
  });

  it('throws the JSON error envelope when a stream is refused before it starts', async () => {
    const f = fakeFetch(400, { error: { code: 'ai_validation', message: 'Streaming does not support image input' } });
    const err = (await new ConsoleApi(new AdminClient(f), 'p1')
      .stream('/v1/playground/stream', {}, () => undefined)
      .catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBe('ai_validation');
  });

  it('maps a network failure to a safe error', async () => {
    const down = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('Failed to fetch')));
    const err = (await new ConsoleApi(new AdminClient(down), 'p1')
      .request('GET', '/v1/jobs')
      .catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBe('network_error');
  });
});

describe('claims helpers', () => {
  it('omits headers that are not set, and a resource scope without both parts', () => {
    expect(claimsToHeaders({})).toEqual({});
    expect(claimsToHeaders({ resourceType: 'collection' })).toEqual({});
  });

  it('names invalid claims without echoing values', () => {
    expect(invalidClaims({ customerTenantId: 'acme' })).toEqual([]);
    const bad = invalidClaims({ customerTenantId: '../etc', resourceType: 'x' });
    expect(bad).toEqual(['customerTenantId', 'resourceScope']);
    expect(bad.join()).not.toContain('../etc');
  });
});

describe('fetchHealth', () => {
  it('reports unreachable APIs as status 0', async () => {
    const down = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('down')));
    await expect(fetchHealth('/health/ready', down)).resolves.toEqual({ ok: false, status: 0, body: null });
    await expect(fetchHealth('/health/live', fakeFetch(200, { status: 'ok' }))).resolves.toMatchObject({ ok: true });
  });
});
