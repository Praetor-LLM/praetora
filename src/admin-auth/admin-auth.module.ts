import { ResourceAllocation } from './resource-allocation.js';
import { TeamService } from './team.service.js';
import { TeamController } from './team.controller.js';
import { OrganizationHost } from './organization-host.js';
import { OrganizationController } from './organization.controller.js';
import { Module } from '@nestjs/common';
import { CONSOLE_DELEGATION } from '../common/auth/console-delegation.js';
import { TenancyModule } from '../tenancy/index.js';
import { ConsoleAccessService } from './console-access.service.js';
import { AdminAuthController } from './admin-auth.controller.js';
import { AdminAuthGuard } from './admin-auth.guard.js';
import { AdminAuthService } from './admin-auth.service.js';
import { AdminRepository } from './admin.repository.js';
import { AdminUsersController } from './admin-users.controller.js';
import { AdminUsersService } from './admin-users.service.js';
import { MembershipRepository } from './membership.repository.js';

// Platform administrator identity (ADR 0020): accounts, sessions, TOTP second factor, sign-in
// throttling and the administrator audit trail. Requires the global DatabaseModule.
@Module({
  imports: [TenancyModule],
  controllers: [TeamController, AdminAuthController, AdminUsersController, OrganizationController],
  providers: [
    ResourceAllocation,
    TeamService,
    OrganizationHost,
    MembershipRepository,
    AdminRepository,
    AdminAuthService,
    AdminUsersService,
    AdminAuthGuard,
    ConsoleAccessService,
    // Product consoles (ADR 0021): platform-auth asks this port to authenticate console users.
    { provide: CONSOLE_DELEGATION, useExisting: ConsoleAccessService },
  ],
  exports: [
    ResourceAllocation,
    OrganizationHost,
    MembershipRepository,
    AdminRepository,
    AdminAuthService,
    AdminAuthGuard,
    ConsoleAccessService,
    CONSOLE_DELEGATION,
  ],
})
export class AdminAuthModule {}
