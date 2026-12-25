import { Body, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { ID_PATTERN, PLATFORM_ACTIONS } from '../tenancy/index.js';
import { z } from 'zod';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { ADMIN_PERMISSIONS, ADMIN_ROLES } from './admin-permissions.js';
import { AdminController, AdminCtx, Client, RequireAdmin, RequireStepUp } from './admin-auth.guard.js';
import { type AdminPrincipal, type ClientInfo } from './admin-auth.service.js';
import { AdminUsersService } from './admin-users.service.js';

const displayName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((v) => !/[<>]/.test(v) && [...v].every((c) => c.charCodeAt(0) >= 32), 'must be plain text');

const createSchema = z.strictObject({
  username: z.string().min(3).max(64),
  displayName,
  role: z.enum(ADMIN_ROLES),
  permissions: z.array(z.enum(ADMIN_PERMISSIONS)).max(ADMIN_PERMISSIONS.length).optional(),
});

const updateSchema = z
  .strictObject({
    displayName: displayName.optional(),
    role: z.enum(ADMIN_ROLES).optional(),
    permissions: z.array(z.enum(ADMIN_PERMISSIONS)).max(ADMIN_PERMISSIONS.length).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to change');

const accessSchema = z.strictObject({
  scopes: z.array(z.enum(PLATFORM_ACTIONS)).min(1).max(PLATFORM_ACTIONS.length),
  allowedCustomerTenantIds: z.array(z.string().regex(ID_PATTERN)).max(500).nullable().default(null),
});

const id = new ParseUUIDPipe();
const productParam = new ZodValidationPipe(z.string().regex(ID_PATTERN));

// Platform administrator accounts (/v1/admin/admins, ADR 0020). Every change needs admins:manage
// and a recent second-factor check (step-up).
@AdminController('admins')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @Get()
  @RequireAdmin('admins:read')
  async list() {
    return { admins: await this.users.list() };
  }

  @Post()
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  create(
    @AdminCtx() p: AdminPrincipal,
    @Body(new ZodValidationPipe(createSchema)) body: z.output<typeof createSchema>,
    @Client() client: ClientInfo,
  ) {
    return this.users.create(p, body, client);
  }

  @Patch(':id')
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  update(
    @AdminCtx() p: AdminPrincipal,
    @Param('id', id) adminId: string,
    @Body(new ZodValidationPipe(updateSchema)) body: z.output<typeof updateSchema>,
    @Client() client: ClientInfo,
  ) {
    return this.users.update(p, adminId, body, client);
  }

  @Post(':id/disable')
  @HttpCode(200)
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  disable(@AdminCtx() p: AdminPrincipal, @Param('id', id) adminId: string, @Client() client: ClientInfo) {
    return this.users.setStatus(p, adminId, 'disabled', client);
  }

  @Post(':id/enable')
  @HttpCode(200)
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  enable(@AdminCtx() p: AdminPrincipal, @Param('id', id) adminId: string, @Client() client: ClientInfo) {
    return this.users.setStatus(p, adminId, 'active', client);
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  resetPassword(@AdminCtx() p: AdminPrincipal, @Param('id', id) adminId: string, @Client() client: ClientInfo) {
    return this.users.resetPassword(p, adminId, client);
  }

  @Post(':id/reset-mfa')
  @HttpCode(200)
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  resetMfa(@AdminCtx() p: AdminPrincipal, @Param('id', id) adminId: string, @Client() client: ClientInfo) {
    return this.users.resetMfa(p, adminId, client);
  }

  @Post(':id/unlock')
  @HttpCode(200)
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  unlock(@AdminCtx() p: AdminPrincipal, @Param('id', id) adminId: string, @Client() client: ClientInfo) {
    return this.users.unlock(p, adminId, client);
  }

  @Get(':id/product-access')
  @RequireAdmin('admins:read')
  productAccess(@Param('id', id) adminId: string) {
    return this.users.productAccess(adminId);
  }

  @Put(':id/product-access/:productId')
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  grantProductAccess(
    @AdminCtx() p: AdminPrincipal,
    @Param('id', id) adminId: string,
    @Param('productId', productParam) productId: string,
    @Body(new ZodValidationPipe(accessSchema)) body: z.output<typeof accessSchema>,
    @Client() client: ClientInfo,
  ) {
    return this.users.grantProductAccess(p, adminId, productId, body, client);
  }

  @Delete(':id/product-access/:productId')
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  revokeProductAccess(
    @AdminCtx() p: AdminPrincipal,
    @Param('id', id) adminId: string,
    @Param('productId', productParam) productId: string,
    @Client() client: ClientInfo,
  ) {
    return this.users.revokeProductAccess(p, adminId, productId, client);
  }

  @Post(':id/revoke-sessions')
  @HttpCode(200)
  @RequireAdmin('admins:manage')
  @RequireStepUp()
  revokeSessions(@AdminCtx() p: AdminPrincipal, @Param('id', id) adminId: string, @Client() client: ClientInfo) {
    return this.users.revokeSessions(p, adminId, client);
  }
}
