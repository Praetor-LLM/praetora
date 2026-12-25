import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { BillingPolicyRepository } from './billing-policy.repository.js';
import { QuotaController } from './quotas/quota.controller.js';
import { QuotaService } from './quotas/quota.service.js';
import { UsageLedgerRepository } from './usage-ledger.repository.js';
import { UsageController } from './usage.controller.js';
import { UsageService } from './usage.service.js';

// Platform-owned usage ledger, payer attribution and audit access (ADR 0006/0007).
// Requires the global DatabaseModule.
@Module({
  imports: [TenancyModule, AuditModule],
  controllers: [UsageController, QuotaController],
  providers: [UsageLedgerRepository, BillingPolicyRepository, UsageService, QuotaService],
  exports: [UsageService, QuotaService],
})
export class UsageModule {}
