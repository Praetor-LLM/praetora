import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/index.js';
import { GatewayModule } from '../gateway/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { CredentialRepository } from './credential.repository.js';
import { CredentialService } from './credential.service.js';
import { CredentialsController } from './credentials.controller.js';

// Control-plane module for provider credentials (BYOK, ADR 0005/0006). Keys are stored by the
// gateway through CREDENTIAL_PROVISIONER; this module keeps opaque references only.
// Requires the global DatabaseModule.
@Module({
  imports: [TenancyModule, AuditModule, GatewayModule],
  controllers: [CredentialsController],
  providers: [CredentialRepository, CredentialService],
  exports: [CredentialService],
})
export class CredentialsModule {}
