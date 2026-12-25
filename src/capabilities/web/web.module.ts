import { Module } from '@nestjs/common';
import { AiModule } from '../../ai/index.js';
import { GatewayModule } from '../../gateway/index.js';
import { TenancyModule } from '../../tenancy/index.js';
import { PAGE_NETWORK, PUBLIC_NETWORK } from './page-transport.js';
import { FetchBodyPipe, WebController } from './web.controller.js';
import { WebService } from './web.service.js';

// web.search, web.fetch and web.answer (ADR 0032). Search goes through the gateway's
// SearchAdapter; pages are fetched by this process over PUBLIC_NETWORK, which reaches public
// addresses only.
@Module({
  imports: [TenancyModule, AiModule, GatewayModule],
  controllers: [WebController],
  providers: [WebService, FetchBodyPipe, { provide: PAGE_NETWORK, useValue: PUBLIC_NETWORK }],
})
export class WebModule {}
