import { Module } from '@nestjs/common';
import { AuthorizationService } from './authorization.service.js';
import { PostgresTenancyDirectory } from './postgres-tenancy-directory.js';
import { TENANCY_DIRECTORY } from './tenancy-directory.js';
import { TenancyRepository } from './tenancy.repository.js';

// Tenant relationships, grants and authorization policy, persisted in PostgreSQL. Requires the
// global DatabaseModule.
@Module({
  providers: [
    TenancyRepository,
    PostgresTenancyDirectory,
    { provide: TENANCY_DIRECTORY, useExisting: PostgresTenancyDirectory },
    AuthorizationService,
  ],
  exports: [TENANCY_DIRECTORY, TenancyRepository, AuthorizationService],
})
export class TenancyModule {}
