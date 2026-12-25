import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { ModelCatalog } from './model-catalog.js';
import { ModelPolicyController } from './model-policy.controller.js';
import { ModelPolicyRepository } from './model-policy.repository.js';
import { ModelPolicyService } from './model-policy.service.js';

// Control-plane module: model catalog and product/customer model policies. Routing applies the
// compiled policy in the data plane (ADR 0023). Requires the global DatabaseModule.
@Module({
  imports: [TenancyModule, AuditModule],
  controllers: [ModelPolicyController],
  providers: [
    { provide: ModelCatalog, useFactory: () => new ModelCatalog() },
    ModelPolicyRepository,
    ModelPolicyService,
  ],
  exports: [ModelCatalog, ModelPolicyService],
})
export class ModelPolicyModule {}
