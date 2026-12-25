import { Module } from '@nestjs/common';
import { AuditEventRepository } from './audit-event.repository.js';

// Tenant-scoped, append-only audit trail (persistence only; the modules that audit emit the
// events). Requires DatabaseModule.
@Module({
  providers: [AuditEventRepository],
  exports: [AuditEventRepository],
})
export class AuditModule {}
