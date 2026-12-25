import { Body, Get, HttpCode, Post } from '@nestjs/common';
import { type z } from 'zod';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { AdminController, AdminCtx, OrganizationRoute, RequireAdmin, RequireStepUp } from './admin-auth.guard.js';
import { type AdminPrincipal } from './admin-auth.service.js';
import { adminErrors } from './admin-errors.js';
import { ConsoleAccessService } from './console-access.service.js';
import { TeamService, teamCommand } from './team.service.js';

function selected(actor: AdminPrincipal) {
  if (actor.authority.kind !== 'organization') throw adminErrors.forbidden();
  return actor.authority.id;
}

@OrganizationRoute()
@AdminController('team')
export class TeamController {
  constructor(
    private readonly team: TeamService,
    private readonly consoles: ConsoleAccessService,
  ) {}
  @Get('products')
  @RequireAdmin('tenants:read')
  async products(@AdminCtx() actor: AdminPrincipal) {
    return { products: await this.consoles.products(actor.admin, selected(actor)) };
  }
  @Get()
  @RequireAdmin('tenants:manage')
  list(@AdminCtx() actor: AdminPrincipal) {
    return this.team.list(selected(actor));
  }
  @Post()
  @HttpCode(200)
  @RequireAdmin('tenants:manage')
  @RequireStepUp()
  change(
    @AdminCtx() actor: AdminPrincipal,
    @Body(new ZodValidationPipe(teamCommand)) body: z.output<typeof teamCommand>,
  ) {
    return this.team.change(selected(actor), body, actor);
  }
}
