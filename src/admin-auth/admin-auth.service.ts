import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { type AdminConfig, APP_CONFIG, type AppConfig } from '../config/index.js';
import { type AdministrativeScope } from '../tenancy/index.js';
import { bounded, ADMIN_EXTENSIONS, type AdminExtensions } from './extensions.js';
import { MembershipRepository } from './membership.repository.js';
import { adminErrors } from './admin-errors.js';
import {
  AdminRepository,
  sha256,
  type SessionStage,
  type StoredAdmin,
  type StoredSession,
} from './admin.repository.js';
import { SlidingWindowLimiter } from './login-throttle.js';
import { dummyPasswordHash, hashPassword, passwordProblem, verifyPassword } from './password.js';
import { SecretBox } from './secret-box.js';
import { generateRecoveryCodes, generateTotpSecret, normaliseRecoveryCode, otpauthUri, verifyTotp } from './totp.js';

export interface ClientInfo {
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly correlationId: string;
}

interface AuthenticatedSession {
  readonly admin: StoredAdmin;
  readonly session: StoredSession;
  readonly tokenHash: string;
}

export interface AdminPrincipal extends AuthenticatedSession {
  readonly authority: AdministrativeScope;
}

export interface SignInResult {
  readonly token: string;
  readonly stage: SessionStage;
}

export type SecondFactor = { readonly code: string } | { readonly recoveryCode: string };

// Pending sessions (password accepted, second factor or setup still to do) live 10 minutes.
const PENDING_MS = 10 * 60_000;
const TOUCH_INTERVAL_MS = 60_000;

// Sign-in, sessions, second factor and self-service account security for platform
// administrators (ADR 0020).
@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger(AdminAuthService.name);
  private readonly cfg: AdminConfig;
  private readonly box: SecretBox;
  private readonly csrfKey: Buffer;
  private readonly recoveryCodeKey: Buffer;
  private readonly ipLimiter: SlidingWindowLimiter;
  // Failures against usernames that do not exist are throttled like real accounts, so a lockout
  // response does not reveal which usernames exist.
  private readonly unknownUserLimiter: SlidingWindowLimiter;

  constructor(
    private readonly admins: AdminRepository,
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly memberships: MembershipRepository,
    @Optional() @Inject(ADMIN_EXTENSIONS) private readonly extensions?: AdminExtensions,
  ) {
    this.cfg = config.admin;
    this.box = new SecretBox(this.cfg.encryptionKey);
    const derivedKey = (label: string) =>
      createHmac('sha256', Buffer.from(this.cfg.encryptionKey.reveal(), 'base64')).update(label).digest();
    this.csrfKey = derivedKey('admin-csrf-v1');
    this.recoveryCodeKey = derivedKey('admin-recovery-code-v1');
    this.ipLimiter = new SlidingWindowLimiter(this.cfg.loginMaxPerIp, this.cfg.loginWindowMs);
    this.unknownUserLimiter = new SlidingWindowLimiter(this.cfg.lockoutThreshold - 1, this.cfg.lockoutMs);
    if (this.cfg.insecureDevelopmentKey && config.nodeEnv !== 'test') {
      this.logger.warn('ADMIN_ENCRYPTION_KEY is not set: using the insecure development key');
    }
  }

  get settings(): AdminConfig {
    return this.cfg;
  }

  // ---- tokens -----------------------------------------------------------------------------

  // Anti-CSRF token for a session: an HMAC of the session token hash under a server key. Not
  // stored; the guard recomputes it.
  csrfToken(tokenHash: string): string {
    return createHmac('sha256', this.csrfKey).update(tokenHash).digest('base64url');
  }

  csrfMatches(tokenHash: string, presented: string | undefined): boolean {
    if (presented === undefined) return false;
    const expected = Buffer.from(this.csrfToken(tokenHash));
    const given = Buffer.from(presented);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  private async openSession(
    admin: StoredAdmin,
    stage: SessionStage,
    client: ClientInfo,
    mfaVerifiedAt: Date | null,
    linkId: string | null = null,
    revision = admin.revision,
  ): Promise<SignInResult> {
    if (revision !== admin.revision) throw adminErrors.unauthenticated();
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    await this.admins.createSession({
      revision,
      linkId,
      method: linkId === null ? 'local' : 'external',
      tokenHash: sha256(token),
      adminId: admin.id,
      stage,
      createdAt: new Date(now),
      expiresAt: new Date(now + (stage === 'active' ? this.cfg.sessionMaxMs : PENDING_MS)),
      mfaVerifiedAt,
      ipAddress: client.ip,
      userAgent: client.userAgent?.slice(0, 200) ?? null,
    });
    return { token, stage };
  }

  // A new token at every stage change, so a token seen before sign-in completed (session
  // fixation) is useless afterwards.
  private async rotate(
    principal: AdminPrincipal,
    admin: StoredAdmin,
    stage: SessionStage,
    client: ClientInfo,
    mfaVerifiedAt: Date | null,
  ): Promise<SignInResult> {
    await this.admins.revokeSession(principal.session.id);
    return this.openSession(admin, stage, client, mfaVerifiedAt, principal.session.linkId, principal.session.revision);
  }

  // ---- session lookup ---------------------------------------------------------------------

  async resolve(token: string | undefined, now: Date = new Date()): Promise<AuthenticatedSession | undefined> {
    if (token === undefined || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const tokenHash = sha256(token);
    const session = await this.admins.findSession(tokenHash);
    if (session === undefined || session.revokedAt !== null || session.expiresAt <= now) return undefined;
    if (session.stage === 'active' && now.getTime() - session.lastSeenAt.getTime() > this.cfg.sessionIdleMs) {
      await this.admins.revokeSession(session.id);
      return undefined;
    }
    const admin = await this.admins.get(session.adminId);
    if (admin === undefined || admin.status !== 'active' || admin.revision !== session.revision) return undefined;
    if (session.method === 'external') {
      if (
        !session.linkId ||
        this.extensions?.authentication === 'local' ||
        !this.extensions?.identity ||
        admin.role !== 'member' ||
        admin.permissions.length ||
        !(await this.memberships.linked(admin.id, session.linkId))
      )
        return undefined;
    } else if (this.extensions?.authentication === 'external-only' && admin.role === 'member') return undefined;
    if (now.getTime() - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS)
      await this.admins.touchSession(session.id, now);
    return { admin, session, tokenHash };
  }

  stepUpFresh(principal: AuthenticatedSession, now: Date = new Date()): boolean {
    const at = principal.session.mfaVerifiedAt;
    return at !== null && now.getTime() - at.getTime() <= this.cfg.stepUpMs;
  }

  // ---- sign-in ----------------------------------------------------------------------------

  private throttleIp(client: ClientInfo): void {
    const wait = this.ipLimiter.attempt(`ip:${client.ip ?? 'unknown'}`);
    if (wait > 0) throw adminErrors.tooManyAttempts(wait);
  }

  private async fail(admin: StoredAdmin, client: ClientInfo, action: string): Promise<never> {
    const lockedUntil = await this.admins.recordFailure(admin.id, this.cfg.lockoutThreshold, this.cfg.lockoutMs);
    await this.audit(admin, client, action, 'failure', lockedUntil ? { locked: true } : {});
    if (lockedUntil !== null) throw adminErrors.tooManyAttempts(lockedUntil.getTime() - Date.now());
    throw action === 'admin.sign_in' ? adminErrors.invalidCredentials() : adminErrors.invalidCode();
  }

  private assertNotLocked(admin: StoredAdmin): void {
    if (admin.lockedUntil !== null && admin.lockedUntil.getTime() > Date.now()) {
      throw adminErrors.tooManyAttempts(admin.lockedUntil.getTime() - Date.now());
    }
  }

  // Accept a fresh verified second factor, otherwise require enrolled local MFA.
  // External providers cannot sign in installation operators or enroll a new factor.
  async externalSignIn(token: string, client: ClientInfo): Promise<SignInResult> {
    this.throttleIp(client);
    try {
      return await this.exchange(token, client);
    } catch (error) {
      await this.admins.appendAudit({
        actorAdminId: null,
        actorUsername: null,
        action: 'admin.external_exchange',
        targetType: 'platform_admin',
        targetId: null,
        outcome: 'failure',
        ipAddress: client.ip,
        correlationId: client.correlationId,
        metadata: {},
      });
      throw error;
    }
  }

  private async exchange(token: string, client: ClientInfo) {
    const provider = this.extensions?.identity;
    if (!provider || this.extensions?.authentication === 'local') throw adminErrors.unauthenticated();
    const identity = await bounded('identity', this.extensions?.timeoutMs, (s) => provider.verify(token, s));
    if (
      typeof identity?.issuer !== 'string' ||
      typeof identity.subject !== 'string' ||
      !identity.issuer ||
      !identity.subject ||
      identity.issuer.length > 255 ||
      identity.subject.length > 255
    )
      throw adminErrors.unauthenticated();
    const link = await this.memberships.link(identity);
    if (!link) throw adminErrors.unauthenticated();
    const admin = await this.admins.get(link.id);
    if (
      !admin ||
      admin.status !== 'active' ||
      admin.role !== 'member' ||
      admin.permissions.length ||
      admin.mustChangePassword
    )
      throw adminErrors.unauthenticated();
    this.assertNotLocked(admin);
    const at = identity.mfaVerifiedAt;
    const now = Date.now();
    if (typeof at === 'number' && Number.isSafeInteger(at) && at <= now && now - at <= this.cfg.stepUpMs) {
      await this.audit(admin, client, 'admin.signed_in', 'success', { method: 'external_mfa' });
      return this.openSession(admin, 'active', client, new Date(at), link.linkId);
    }
    if (!admin.totpSecret) throw adminErrors.unauthenticated();
    await this.audit(admin, client, 'admin.external_verified', 'success');
    return this.openSession(admin, 'mfa', client, null, link.linkId);
  }

  async signIn(usernameInput: string, password: string, client: ClientInfo): Promise<SignInResult> {
    this.throttleIp(client);
    const username = usernameInput.trim().toLowerCase();
    const admin = await this.admins.findByUsername(username);
    if (
      admin === undefined ||
      !admin.passwordHash ||
      (admin.role === 'member' && this.extensions?.authentication === 'external-only')
    ) {
      // Same work and same responses as for a real account.
      await verifyPassword(password, await dummyPasswordHash());
      const wait = this.unknownUserLimiter.attempt(`user:${username}`);
      await this.admins.appendAudit({
        actorAdminId: null,
        actorUsername: null,
        action: 'admin.sign_in',
        targetType: 'platform_admin',
        targetId: null,
        outcome: 'failure',
        ipAddress: client.ip,
        correlationId: client.correlationId,
        metadata: { reason: 'unknown_user' },
      });
      throw wait > 0 ? adminErrors.tooManyAttempts(this.cfg.lockoutMs) : adminErrors.invalidCredentials();
    }
    this.assertNotLocked(admin);
    const ok = await verifyPassword(password, admin.passwordHash);
    if (!ok) return this.fail(admin, client, 'admin.sign_in');
    if (admin.status !== 'active') {
      await this.audit(admin, client, 'admin.sign_in', 'denied', { reason: 'disabled' });
      throw adminErrors.invalidCredentials();
    }
    const stage: SessionStage = admin.mustChangePassword
      ? 'password_change'
      : admin.totpSecret === null
        ? 'mfa_enrollment'
        : 'mfa';
    await this.audit(admin, client, 'admin.password_verified', 'success', { next: stage });
    return this.openSession(admin, stage, client, null);
  }

  // Recovery codes are short enough to guess offline from a plain hash. Keyed with a server key and
  // bound to the account, a copy of the database alone does not reveal them.
  private recoveryCodeHash(adminId: string, normalised: string): string {
    return createHmac('sha256', this.recoveryCodeKey).update(`${adminId}:${normalised}`).digest('hex');
  }

  private async issueRecoveryCodes(adminId: string): Promise<string[]> {
    const codes = generateRecoveryCodes();
    await this.admins.replaceRecoveryCodes(
      adminId,
      codes.map((c) => this.recoveryCodeHash(adminId, normaliseRecoveryCode(c)!)),
    );
    return codes;
  }

  private async checkSecondFactor(admin: StoredAdmin, factor: SecondFactor): Promise<boolean> {
    if ('recoveryCode' in factor) {
      const normalised = normaliseRecoveryCode(factor.recoveryCode);
      return (
        normalised !== undefined &&
        this.admins.consumeRecoveryCode(admin.id, this.recoveryCodeHash(admin.id, normalised))
      );
    }
    if (admin.totpSecret === null) return false;
    const step = verifyTotp(this.box.open(admin.totpSecret, admin.id), factor.code, admin.totpLastStep);
    return step !== undefined && this.admins.acceptTotpStep(admin.id, step);
  }

  async verifySecondFactor(principal: AdminPrincipal, factor: SecondFactor, client: ClientInfo): Promise<SignInResult> {
    this.throttleIp(client);
    const admin = principal.admin;
    this.assertNotLocked(admin);
    if (!(await this.checkSecondFactor(admin, factor))) return this.fail(admin, client, 'admin.mfa');
    await this.admins.clearFailures(admin.id);
    await this.admins.update(admin.id, { lastLoginAt: new Date() });
    await this.audit(admin, client, 'admin.signed_in', 'success', {
      method: 'recoveryCode' in factor ? 'recovery_code' : 'totp',
    });
    return this.rotate(principal, admin, 'active', client, new Date());
  }

  // ---- password -----------------------------------------------------------------------------

  async changePassword(
    principal: AdminPrincipal,
    current: string,
    next: string,
    client: ClientInfo,
  ): Promise<SignInResult> {
    this.throttleIp(client);
    const admin = principal.admin;
    this.assertNotLocked(admin);
    if (!admin.passwordHash || !(await verifyPassword(current, admin.passwordHash)))
      return this.fail(admin, client, 'admin.password_change');
    const problem = passwordProblem(next, admin.username);
    if (problem !== undefined) throw adminErrors.validation([{ path: 'newPassword', message: problem }]);
    if (await verifyPassword(next, admin.passwordHash)) {
      throw adminErrors.validation([{ path: 'newPassword', message: 'must differ from the current password' }]);
    }
    const updated = (await this.admins.update(admin.id, {
      passwordHash: await hashPassword(next),
      mustChangePassword: false,
      passwordChangedAt: new Date(),
    }))!;
    // Every other session ends; this one continues with a fresh token.
    await this.admins.revokeAllSessions(admin.id, principal.session.id);
    await this.audit(admin, client, 'admin.password_changed', 'success');
    const stage: SessionStage =
      principal.session.stage === 'active' ? 'active' : updated.totpSecret === null ? 'mfa_enrollment' : 'mfa';
    return this.rotate(principal, updated, stage, client, stage === 'active' ? principal.session.mfaVerifiedAt : null);
  }

  // ---- TOTP enrollment --------------------------------------------------------------------

  async startEnrollment(principal: AdminPrincipal): Promise<{ secret: string; otpauthUri: string }> {
    const secret = generateTotpSecret();
    await this.admins.update(principal.admin.id, { totpPendingSecret: this.box.seal(secret, principal.admin.id) });
    return { secret, otpauthUri: otpauthUri(this.cfg.mfaIssuer, principal.admin.username, secret) };
  }

  async confirmEnrollment(
    principal: AdminPrincipal,
    code: string,
    client: ClientInfo,
  ): Promise<SignInResult & { recoveryCodes: string[] }> {
    this.throttleIp(client);
    const admin = principal.admin;
    this.assertNotLocked(admin);
    if (admin.totpPendingSecret === null) throw adminErrors.invalidCode();
    const secret = this.box.open(admin.totpPendingSecret, admin.id);
    const step = verifyTotp(secret, code, null);
    if (step === undefined) return this.fail(admin, client, 'admin.mfa_enrollment');
    const updated = (await this.admins.update(admin.id, {
      totpSecret: this.box.seal(secret, admin.id),
      totpPendingSecret: null,
      totpEnabledAt: new Date(),
      totpLastStep: step,
      lastLoginAt: new Date(),
    }))!;
    const recoveryCodes = await this.issueRecoveryCodes(admin.id);
    await this.admins.clearFailures(admin.id);
    await this.audit(admin, client, 'admin.mfa_enrolled', 'success');
    const result = await this.rotate(principal, updated, 'active', client, new Date());
    return { ...result, recoveryCodes };
  }

  // ---- step-up, recovery codes, sessions --------------------------------------------------

  async stepUp(principal: AdminPrincipal, factor: SecondFactor, client: ClientInfo): Promise<void> {
    this.throttleIp(client);
    this.assertNotLocked(principal.admin);
    if (!(await this.checkSecondFactor(principal.admin, factor))) {
      return this.fail(principal.admin, client, 'admin.step_up');
    }
    await this.admins.clearFailures(principal.admin.id);
    await this.admins.markSessionMfa(principal.session.id, new Date());
    await this.audit(principal.admin, client, 'admin.step_up', 'success');
  }

  async regenerateRecoveryCodes(principal: AdminPrincipal, client: ClientInfo): Promise<string[]> {
    const codes = await this.issueRecoveryCodes(principal.admin.id);
    await this.audit(principal.admin, client, 'admin.recovery_codes_regenerated', 'success');
    return codes;
  }

  async signOut(principal: AdminPrincipal, client: ClientInfo): Promise<void> {
    await this.admins.revokeSession(principal.session.id);
    await this.audit(principal.admin, client, 'admin.signed_out', 'success');
  }

  async audit(
    admin: StoredAdmin,
    client: ClientInfo,
    action: string,
    outcome: 'success' | 'failure' | 'denied',
    metadata: Record<string, string | number | boolean> = {},
  ): Promise<void> {
    await this.admins.appendAudit({
      actorAdminId: admin.id,
      actorUsername: admin.username,
      action,
      targetType: 'platform_admin',
      targetId: admin.id,
      outcome,
      ipAddress: client.ip,
      correlationId: client.correlationId,
      metadata,
    });
  }
}
