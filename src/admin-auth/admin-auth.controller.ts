import { TeamService } from './team.service.js';
import { TenancyRepository } from '../tenancy/index.js';
import { Body, Get, HttpCode, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common';
import { type FastifyReply } from 'fastify';
import { z } from 'zod';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { clearSessionCookie, setSessionCookie } from './admin-cookies.js';
import { AdminController, AdminCtx, AdminPublic, AdminStages, Client, RequireStepUp } from './admin-auth.guard.js';
import { AdminAuthService, type AdminPrincipal, type ClientInfo, type SignInResult } from './admin-auth.service.js';
import { AdminRepository, sha256 } from './admin.repository.js';
import { ConsoleAccessService } from './console-access.service.js';
import { adminView } from './admin-users.service.js';
import { MembershipRepository } from './membership.repository.js';

const signInSchema = z.union([
  z.strictObject({
    username: z.string().min(1).max(64),
    password: z.string().min(1).max(256),
  }),
  z.strictObject({ token: z.string().min(1).max(8192) }),
]);

const factorSchema = z.union([
  z.strictObject({ code: z.string().regex(/^\d{6}$/, 'must be a 6-digit code') }),
  z.strictObject({ recoveryCode: z.string().min(10).max(16) }),
]);

const codeSchema = z.strictObject({ code: z.string().regex(/^\d{6}$/, 'must be a 6-digit code') });

const passwordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(1).max(256),
});

const ALL_STAGES = ['password_change', 'mfa_enrollment', 'mfa', 'active'] as const;

// Sign-in and self-service security for platform administrators (/v1/admin/auth, ADR 0020).
// Responses never include password hashes, TOTP seeds (except once, during enrollment, to the
// account itself) or session tokens (only in the HttpOnly cookie).
@AdminController('auth')
export class AdminAuthController {
  constructor(
    private readonly auth: AdminAuthService,
    private readonly admins: AdminRepository,
    private readonly consoles: ConsoleAccessService,
    private readonly memberships: MembershipRepository,
    private readonly tenancy: TenancyRepository,
    private readonly team: TeamService,
  ) {}

  private issue(res: FastifyReply, result: SignInResult) {
    const cfg = this.auth.settings;
    setSessionCookie(res, cfg, result.token, result.stage === 'active' ? cfg.sessionMaxMs : 10 * 60_000);
    return { stage: result.stage, csrfToken: this.auth.csrfToken(sha256(result.token)) };
  }

  @Post('login')
  @HttpCode(200)
  @AdminPublic()
  async login(
    @Body(new ZodValidationPipe(signInSchema)) body: z.output<typeof signInSchema>,
    @Client() client: ClientInfo,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const result =
      'token' in body
        ? await this.auth.externalSignIn(body.token, client)
        : await this.auth.signIn(body.username, body.password, client);
    return this.issue(res, result);
  }

  @Get('session')
  @AdminStages(...ALL_STAGES)
  async session(@AdminCtx() p: AdminPrincipal) {
    const stepUpUntil =
      p.session.mfaVerifiedAt === null
        ? null
        : new Date(p.session.mfaVerifiedAt.getTime() + this.auth.settings.stepUpMs).toISOString();
    return {
      stage: p.session.stage,
      csrfToken: this.auth.csrfToken(p.tokenHash),
      admin: adminView(p.admin),
      session: {
        id: p.session.id,
        createdAt: p.session.createdAt.toISOString(),
        expiresAt: p.session.expiresAt.toISOString(),
      },
      stepUpValidUntil: stepUpUntil,
      idleTimeoutMinutes: this.auth.settings.sessionIdleMs / 60_000,
      recoveryCodesRemaining:
        p.session.stage === 'active' ? await this.admins.remainingRecoveryCodes(p.admin.id) : null,
    };
  }

  @Post('mfa')
  @HttpCode(200)
  @AdminStages('mfa')
  async mfa(
    @AdminCtx() p: AdminPrincipal,
    @Body(new ZodValidationPipe(factorSchema)) body: z.output<typeof factorSchema>,
    @Client() client: ClientInfo,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    return this.issue(res, await this.auth.verifySecondFactor(p, body, client));
  }

  @Post('password')
  @HttpCode(200)
  @AdminStages('password_change', 'active')
  async password(
    @AdminCtx() p: AdminPrincipal,
    @Body(new ZodValidationPipe(passwordSchema)) body: z.output<typeof passwordSchema>,
    @Client() client: ClientInfo,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    return this.issue(res, await this.auth.changePassword(p, body.currentPassword, body.newPassword, client));
  }

  @Post('mfa/enroll')
  @HttpCode(200)
  @AdminStages('mfa_enrollment')
  async startEnrollment(@AdminCtx() p: AdminPrincipal) {
    return this.auth.startEnrollment(p);
  }

  @Post('mfa/enroll/confirm')
  @HttpCode(200)
  @AdminStages('mfa_enrollment')
  async confirmEnrollment(
    @AdminCtx() p: AdminPrincipal,
    @Body(new ZodValidationPipe(codeSchema)) body: z.output<typeof codeSchema>,
    @Client() client: ClientInfo,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const result = await this.auth.confirmEnrollment(p, body.code, client);
    return { ...this.issue(res, result), recoveryCodes: result.recoveryCodes };
  }

  @Post('step-up')
  @HttpCode(200)
  async stepUp(
    @AdminCtx() p: AdminPrincipal,
    @Body(new ZodValidationPipe(factorSchema)) body: z.output<typeof factorSchema>,
    @Client() client: ClientInfo,
  ) {
    await this.auth.stepUp(p, body, client);
    return { stepUpValidUntil: new Date(Date.now() + this.auth.settings.stepUpMs).toISOString() };
  }

  @Post('recovery-codes')
  @HttpCode(200)
  @RequireStepUp()
  async recoveryCodes(@AdminCtx() p: AdminPrincipal, @Client() client: ClientInfo) {
    return { recoveryCodes: await this.auth.regenerateRecoveryCodes(p, client) };
  }

  @Get('invitations')
  invitations(@AdminCtx() p: AdminPrincipal) {
    return this.team.pending(p.admin.id);
  }
  @Post('invitations')
  @HttpCode(200)
  @RequireStepUp()
  accept(
    @AdminCtx() p: AdminPrincipal,
    @Body(new ZodValidationPipe(z.strictObject({ id: z.uuid() }))) body: { id: string },
  ) {
    return this.team.accept(p, body.id);
  }
  @Get('memberships')
  async membershipsForAccount(@AdminCtx() p: AdminPrincipal) {
    const memberships = await this.memberships.list(p.admin.id);
    const eligible = new Set((await this.tenancy.eligible(memberships.map((m) => m.organizationId))).map((o) => o.id));
    return { memberships: memberships.filter((m) => eligible.has(m.organizationId)) };
  }

  // Product consoles the signed-in user can open (ADR 0021).
  @Get('products')
  async products(@AdminCtx() p: AdminPrincipal) {
    return { products: await this.consoles.products(p.admin) };
  }

  @Get('sessions')
  async sessions(@AdminCtx() p: AdminPrincipal) {
    const sessions = await this.admins.activeSessions(p.admin.id, new Date());
    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        current: s.id === p.session.id,
        stage: s.stage,
        createdAt: s.createdAt.toISOString(),
        lastSeenAt: s.lastSeenAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        ipAddress: s.ipAddress,
        userAgent: s.userAgent,
      })),
    };
  }

  @Post('sessions/:id/revoke')
  @HttpCode(200)
  async revokeSession(
    @AdminCtx() p: AdminPrincipal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Client() client: ClientInfo,
  ) {
    // Only the caller's own sessions can be revoked here.
    const revoked = await this.admins.revokeSession(id, p.admin.id);
    if (revoked) await this.auth.audit(p.admin, client, 'admin.session_revoked', 'success');
    return { revoked };
  }

  @Post('logout')
  @HttpCode(200)
  @AdminStages(...ALL_STAGES)
  async logout(
    @AdminCtx() p: AdminPrincipal,
    @Client() client: ClientInfo,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    await this.auth.signOut(p, client);
    clearSessionCookie(res, this.auth.settings);
    return { signedOut: true };
  }
}
