import { Module } from '@nestjs/common';
import { DataPlaneModule } from '../data-plane/index.js';
import { AiService } from './ai.service.js';
import { CapabilitiesController } from './capabilities.controller.js';
import { PlaygroundController } from './playground.controller.js';

// Control-plane side of AI invocation: capability discovery, the console Playground and
// AiService for in-process callers. The public live path (/v1/ai/*) is the data plane's
// (src/data-plane, ADR 0023); its engine is reused here.
@Module({
  imports: [DataPlaneModule],
  controllers: [CapabilitiesController, PlaygroundController],
  providers: [AiService],
  exports: [AiService, DataPlaneModule],
})
export class AiModule {}
