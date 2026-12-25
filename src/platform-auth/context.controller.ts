import { Controller, Get } from '@nestjs/common';
import { type PlatformAction, type ResourceScope } from '../tenancy/index.js';
import { Ctx } from './decorators.js';
import { type RequestContext } from './request-context.js';

export interface ContextResponse {
  readonly apiKeyId: string | null;
  readonly principal: 'product_api_key' | 'console_user';
  readonly productTenantId: string;
  readonly customerTenantId: string | null;
  readonly resourceScope: ResourceScope | null;
  readonly actorId: string | null;
  readonly scopes: readonly PlatformAction[];
  readonly environment: string;
}

// GET /v1/context: lets an integrating product verify which trusted context its credential and
// tenant headers resolve to. Returns only the caller's own identifiers.
@Controller('context')
export class ContextController {
  @Get()
  current(@Ctx() context: RequestContext): ContextResponse {
    return {
      apiKeyId: context.principal.apiKeyId,
      principal: context.principal.kind,
      productTenantId: context.productTenantId,
      customerTenantId: context.customerTenantId,
      resourceScope: context.resourceScope,
      actorId: context.actorId,
      scopes: context.scopes,
      environment: context.environment,
    };
  }
}
