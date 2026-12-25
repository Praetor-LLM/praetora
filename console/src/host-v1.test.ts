import { it, expect } from 'vitest';
import { organizationConsole } from './host-v1';

it('keeps authority per client, limits headers and cancels obsolete requests', async () => {
  const paths: string[] = [];
  const transport: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    paths.push(
      (typeof input === 'string' ? input : 'unexpected') + ' ' + String(headers.get('x-praetor-organization')),
    );
    return Promise.resolve(Response.json({ products: [] }));
  };
  const first = organizationConsole('north', transport);
  const second = organizationConsole('south', transport);
  await first.client.products();
  await second.client.products();
  await first.client.memberships();
  await first.client.myProducts();
  await first.client.tenantRequest('p1', {}, 'GET', '/v1/context');
  await expect(first.client.request('GET', '/platform/overview')).rejects.toMatchObject({ status: 403 });
  first.dispose();
  await expect(first.client.products()).rejects.toThrow();
  await second.client.products();
  expect(paths).toEqual([
    '/v1/admin/products north',
    '/v1/admin/products south',
    '/v1/admin/auth/memberships null',
    '/v1/admin/team/products north',
    '/v1/context north',
    '/v1/admin/products south',
  ]);
  second.dispose();
});
