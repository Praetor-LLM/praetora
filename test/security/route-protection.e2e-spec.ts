import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_ROUTE_KEY } from '../../src/common/auth/admin-route.decorator.js';
import { DATA_PLANE_ROUTE_KEY } from '../../src/common/auth/data-plane-route.decorator.js';
import { IS_PUBLIC_KEY } from '../../src/common/auth/public.decorator.js';
import { REQUIRED_SCOPES_KEY } from '../../src/platform-auth/decorators.js';
import { createTestApp } from '../support/create-test-app.js';
import { seedTenancy } from '../support/tenancy-fixtures.js';

// Handlers deliberately open to any authenticated product (no specific scope). Everything else
// that is not @Public() must declare @RequireScopes().
const AUTHENTICATED_ONLY = new Set(['ContextController.current']);
// Admin self-service (sign-in, own sessions and security): any signed-in administrator.
const ADMIN_SELF_SERVICE = 'AdminAuthController.';
const ADMIN_PERMISSIONS_KEY = 'admin-auth:permissions';
const PUBLIC_PREFIXES = ['/health/'];

interface DiscoveredRoute {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly isPublic: boolean;
  readonly scopes: readonly string[] | undefined;
  readonly admin: boolean;
  readonly dataPlane: boolean;
  readonly adminPermissions: readonly string[] | undefined;
}

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD', 'SEARCH'];

// Security test matrix: route protection (docs/security-test-matrix.md, scenario S1).
describe('Route protection (security)', () => {
  let app: NestFastifyApplication;
  let routes: DiscoveredRoute[];

  beforeAll(async () => {
    ({ app } = await createTestApp());
    routes = [];
    for (const module of app.get(ModulesContainer).values()) {
      for (const wrapper of module.controllers.values()) {
        const controller = wrapper.metatype as (new (...args: never[]) => object) | undefined;
        if (controller === undefined || wrapper.instance === undefined) continue;
        const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '');
        const classPublic = Reflect.getMetadata(IS_PUBLIC_KEY, controller) === true;
        const admin = Reflect.getMetadata(ADMIN_ROUTE_KEY, controller) === true;
        const dataPlane = Reflect.getMetadata(DATA_PLANE_ROUTE_KEY, controller) === true;
        const classAdminPermissions = Reflect.getMetadata(ADMIN_PERMISSIONS_KEY, controller) as string[] | undefined;
        const prototype = controller.prototype as Record<string, unknown>;
        for (const key of Object.getOwnPropertyNames(prototype)) {
          const handler = prototype[key];
          if (key === 'constructor' || typeof handler !== 'function') continue;
          const method = Reflect.getMetadata(METHOD_METADATA, handler) as number | undefined;
          if (method === undefined) continue;
          const paths = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
          for (const sub of Array.isArray(paths) ? paths : [paths ?? ''])
            routes.push({
              name: `${controller.name}.${key}`,
              method: METHODS[method] ?? 'GET',
              path: `/v1/${[base, sub].filter((p) => p !== '' && p !== '/').join('/')}`.replace(/\/+/g, '/'),
              isPublic: classPublic || Reflect.getMetadata(IS_PUBLIC_KEY, handler) === true,
              scopes: Reflect.getMetadata(REQUIRED_SCOPES_KEY, handler) as string[] | undefined,
              admin,
              dataPlane,
              adminPermissions:
                (Reflect.getMetadata(ADMIN_PERMISSIONS_KEY, handler) as string[] | undefined) ?? classAdminPermissions,
            });
        }
      }
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('discovers every controller route', () => {
    expect(routes.length).toBeGreaterThan(30);
  });

  it('marks only health endpoints public', () => {
    const publicRoutes = routes.filter((r) => r.isPublic).map((r) => r.name);
    expect(publicRoutes.every((name) => name.startsWith('HealthController.'))).toBe(true);
  });

  it('requires an explicit scope on every tenant-facing handler', () => {
    const missing = routes
      .filter(
        (r) =>
          !r.isPublic &&
          !r.admin &&
          !r.dataPlane &&
          !AUTHENTICATED_ONLY.has(r.name) &&
          (r.scopes === undefined || r.scopes.length === 0),
      )
      .map((r) => r.name);
    expect(missing).toEqual([]);
  });

  // The data plane (ADR 0023) authenticates from policy snapshots instead of the platform guard and
  // checks each capability's scope itself (tested in test/contract). Only /v1/ai/* may opt out.
  it('lets only /v1/ai/* routes authorize in the data plane', () => {
    const dataPlane = routes.filter((r) => r.dataPlane);
    expect(dataPlane.map((r) => r.name).sort()).toEqual(['DataPlaneController.invoke', 'DataPlaneController.stream']);
    expect(dataPlane.every((r) => r.path.startsWith('/v1/ai/') && !r.isPublic && !r.admin)).toBe(true);
  });

  it('requires an explicit administrator permission on every admin handler except self-service', () => {
    const adminRoutes = routes.filter((r) => r.admin);
    expect(adminRoutes.length).toBeGreaterThan(30);
    expect(adminRoutes.every((r) => r.path.startsWith('/v1/admin/'))).toBe(true);
    const missing = adminRoutes
      .filter((r) => !r.name.startsWith(ADMIN_SELF_SERVICE))
      .filter((r) => r.adminPermissions === undefined || r.adminPermissions.length === 0)
      .map((r) => r.name);
    expect(missing).toEqual([]);
    // No product-key scope metadata leaks onto admin routes, and no admin route is @Public().
    expect(adminRoutes.filter((r) => r.scopes !== undefined || r.isPublic).map((r) => r.name)).toEqual([]);
  });

  it('rejects admin routes without an administrator session, even with a product key', async () => {
    const seeded = await seedTenancy(app);
    for (const route of routes.filter((r) => r.admin)) {
      const path = route.path.replace(/:[A-Za-z]+/g, (param) =>
        param === ':keyId'
          ? 'a'.repeat(24)
          : param === ':productId' || param === ':customerId'
            ? 'p1'
            : '00000000-0000-4000-8000-000000000000',
      );
      const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete' | 'patch';
      for (const headers of [{}, { 'x-praetor-admin': '1', authorization: `Bearer ${seeded.keys.full}` }]) {
        const res = await request(app.getHttpServer())[method](path).set(headers).send({});
        if (route.name === 'AdminAuthController.login' && 'authorization' in headers) {
          // The sign-in endpoint itself is reachable; it ignores product keys and validates the body.
          expect(res.status, `${route.method} ${path}`).toBe(400);
          continue;
        }
        expect(res.status, `${route.method} ${path}`).toBe(401);
        expect(res.body.error.code).toBe('admin_unauthenticated');
      }
    }
  });

  it('rejects unauthenticated calls to every non-public route with 401', async () => {
    for (const route of routes.filter((r) => !r.isPublic && !r.admin)) {
      const path = route.path.replace(/:[A-Za-z]+/g, (param) =>
        param === ':version' ? '1' : param === ':window' ? 'day' : '00000000-0000-4000-8000-000000000000',
      );
      if (PUBLIC_PREFIXES.some((p) => path.startsWith(p))) continue;
      const res = await request(app.getHttpServer())
        [route.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete']('/' + path.replace(/^\//, ''))
        .send({});
      expect(res.status, `${route.method} ${path}`).toBe(401);
      expect(res.body.error.code).toBe('unauthenticated');
    }
  });

  it('rejects spoofed bearer tokens and malformed keys', async () => {
    for (const token of ['prt_test_' + '0'.repeat(24) + '_' + '1'.repeat(64), 'sk-test-fake-0000', 'Bearer']) {
      await request(app.getHttpServer()).get('/v1/context').set('authorization', `Bearer ${token}`).expect(401);
    }
  });
});
