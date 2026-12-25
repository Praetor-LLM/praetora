import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { vi } from 'vitest';
import { type AdminRole, AdminRepository, hashPassword, permissionsFor } from '../../src/admin-auth/index.js';
import { type AdminPermission } from '../../src/admin-auth/admin-permissions.js';
import { SecretBox } from '../../src/admin-auth/secret-box.js';
import { generateTotpSecret, hotp, totpStep } from '../../src/admin-auth/totp.js';
import { type AppConfig } from '../../src/config/index.js';

// Test helpers for platform administrators (ADR 0020). Codes are computed from the account's
// TOTP secret like an authenticator app would. A code's 30-second step can be used only once,
// so nextCode() moves the (faked) clock forward when a step has already been used.

let lastStep = 0;

// Call in beforeAll: fakes Date only (timers still run) so tests can step the TOTP clock.
export function useAdminClock(): void {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
}

export function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

export function nextCode(secret: string): string {
  let step = totpStep();
  if (step <= lastStep) {
    advance((lastStep - step + 1) * 30_000);
    step = totpStep();
  }
  lastStep = step;
  return hotp(secret, step);
}

export interface SeededAdmin {
  readonly id: string;
  readonly username: string;
  readonly password: string;
  readonly totpSecret: string;
}

// A fully set-up account (password changed, authenticator enrolled), written directly.
export async function seedAdmin(
  app: INestApplication,
  config: AppConfig,
  username: string,
  role: AdminRole,
  custom: AdminPermission[] = [],
): Promise<SeededAdmin> {
  const repo = app.get(AdminRepository);
  const password = `pw-${username}-correct-horse`;
  const admin = await repo.create({
    username,
    displayName: username,
    passwordHash: await hashPassword(password),
    role,
    permissions: permissionsFor(role, custom),
    createdBy: null,
  });
  const totpSecret = generateTotpSecret();
  await repo.update(admin.id, {
    mustChangePassword: false,
    totpSecret: new SecretBox(config.admin.encryptionKey).seal(totpSecret, admin.id),
    totpEnabledAt: new Date(),
  });
  return { id: admin.id, username, password, totpSecret };
}

// A browser-like client: keeps the session cookie and the anti-CSRF token.
export class AdminAgent {
  cookie: string | undefined;
  csrf: string | undefined;

  constructor(private readonly app: INestApplication) {}

  private capture(res: request.Response): void {
    const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
    for (const c of raw ?? []) {
      const [pair] = c.split(';');
      const value = pair!.slice(pair!.indexOf('=') + 1);
      this.cookie = value === '' ? undefined : pair;
    }
    const body = res.body as { csrfToken?: unknown };
    if (typeof body?.csrfToken === 'string') this.csrf = body.csrfToken;
  }

  async send(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) {
    let req = request(this.app.getHttpServer() as Parameters<typeof request>[0])
      [method](path)
      .set('x-praetor-admin', '1');
    if (this.cookie) req = req.set('cookie', this.cookie);
    if (this.csrf) req = req.set('x-csrf-token', this.csrf);
    const res = body === undefined ? await req : await req.send(body);
    this.capture(res);
    return res;
  }

  // A product console request (ADR 0021): tenant route, session cookie, product header.
  async inProduct(
    productId: string,
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    body?: object,
    extra: Record<string, string> = {},
  ) {
    let req = request(this.app.getHttpServer() as Parameters<typeof request>[0])
      [method](path)
      .set('x-praetor-admin', '1')
      .set('x-praetor-product', productId)
      .set(extra);
    if (this.cookie) req = req.set('cookie', this.cookie);
    if (this.csrf) req = req.set('x-csrf-token', this.csrf);
    return body === undefined ? req : req.send(body);
  }

  get = (path: string) => this.send('get', path);
  post = (path: string, body: object = {}) => this.send('post', path, body);

  // Password then TOTP; leaves the agent fully signed in.
  async signIn(admin: SeededAdmin): Promise<void> {
    const login = await this.post('/v1/admin/auth/login', { username: admin.username, password: admin.password });
    if (login.status !== 200) throw new Error(`login failed: ${login.status} ${JSON.stringify(login.body)}`);
    const mfa = await this.post('/v1/admin/auth/mfa', { code: nextCode(admin.totpSecret) });
    if (mfa.status !== 200) throw new Error(`mfa failed: ${mfa.status} ${JSON.stringify(mfa.body)}`);
  }

  async stepUp(admin: SeededAdmin): Promise<void> {
    const res = await this.post('/v1/admin/auth/step-up', { code: nextCode(admin.totpSecret) });
    if (res.status !== 200) throw new Error(`step-up failed: ${res.status}`);
  }
}
