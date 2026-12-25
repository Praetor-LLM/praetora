import { OrganizationReportsController } from './organization-reports.controller.js';
import { Module } from '@nestjs/common';
import { AdminAuthModule } from '../admin-auth/index.js';
import { AuditModule } from '../audit/index.js';
import { CredentialsModule } from '../credentials/index.js';
import { JobsModule } from '../jobs/index.js';
import { PlatformAuthModule } from '../platform-auth/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { UsageModule } from '../usage/index.js';
import { AdminAuditor } from './admin-auditor.js';
import { AdminPlatformController } from './admin-platform.controller.js';
import { AdminTenantsController } from './admin-tenants.controller.js';

// Platform administration API (ADR 0020): tenants, grants, API keys, monitoring and operations
// for signed-in platform administrators. Control plane only; never reachable with product keys.
@Module({
  imports: [
    AdminAuthModule,
    AuditModule,
    CredentialsModule,
    JobsModule,
    PlatformAuthModule,
    TenancyModule,
    UsageModule,
  ],
  controllers: [OrganizationReportsController, AdminTenantsController, AdminPlatformController],
  providers: [AdminAuditor],
})
export class AdminModule {}
