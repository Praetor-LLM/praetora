import { AdminAuthModule } from '../admin-auth/index.js';
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { CustomerService } from './customer.service.js';
import { CustomersController } from './customers.controller.js';

// Product-facing customer tenant management (ADR 0025). Administrators keep the admin API and
// CLI; this module lets a product create its own customers. Requires the global DatabaseModule.
@Module({
  imports: [AdminAuthModule, TenancyModule, AuditModule],
  controllers: [CustomersController],
  providers: [CustomerService],
})
export class CustomersModule {}
