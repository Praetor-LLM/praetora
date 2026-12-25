import { Controller, Get } from '@nestjs/common';
import { RequireScopes } from '../platform-auth/index.js';
import { CapabilityRegistry } from '../data-plane/index.js';
import { type CapabilitySummary } from './contracts/index.js';

// GET /v1/capabilities: product-agnostic capability discovery with versions and status.
@Controller('capabilities')
export class CapabilitiesController {
  constructor(private readonly registry: CapabilityRegistry) {}

  @Get()
  @RequireScopes('ai:invoke')
  list(): { capabilities: CapabilitySummary[] } {
    return { capabilities: this.registry.list() };
  }
}
