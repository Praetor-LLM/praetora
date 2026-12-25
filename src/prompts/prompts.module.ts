import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { PromptRepository } from './prompt.repository.js';
import { PromptService } from './prompt.service.js';
import { PromptsController } from './prompts.controller.js';

// Versioned prompt templates; AiModule binds PromptService as PROMPT_RESOLVER.
// Requires the global DatabaseModule.
@Module({
  imports: [TenancyModule, AuditModule],
  controllers: [PromptsController],
  providers: [PromptRepository, PromptService],
  exports: [PromptService],
})
export class PromptsModule {}
