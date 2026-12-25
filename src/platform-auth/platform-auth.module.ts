import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AdminAuthModule } from '../admin-auth/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { ApiKeyAuthenticator } from './api-key.authenticator.js';
import { ApiKeyRepository } from './api-key.repository.js';
import { PRODUCT_API_KEY_STORE } from './api-key-store.js';
import { ContextController } from './context.controller.js';
import { PlatformAuthGuard } from './platform-auth.guard.js';
import { PostgresProductApiKeyStore } from './postgres-api-key-store.js';
import { TenantContextResolver } from './tenant-context.resolver.js';
import { TrustedContextRehydrator } from './trusted-context.js';

// Authenticates consuming products and builds the trusted RequestContext. Registers
// PlatformAuthGuard globally: every route needs a valid platform API key unless @Public().
// Keys are persisted in PostgreSQL (platform_api_keys); requires the global DatabaseModule.
@Module({
  // AdminAuthModule provides CONSOLE_DELEGATION: console users acting in a product console (ADR 0021).
  imports: [TenancyModule, AdminAuthModule],
  controllers: [ContextController],
  providers: [
    ApiKeyRepository,
    PostgresProductApiKeyStore,
    { provide: PRODUCT_API_KEY_STORE, useExisting: PostgresProductApiKeyStore },
    ApiKeyAuthenticator,
    TenantContextResolver,
    TrustedContextRehydrator,
    { provide: APP_GUARD, useClass: PlatformAuthGuard },
  ],
  exports: [PRODUCT_API_KEY_STORE, ApiKeyRepository, TrustedContextRehydrator, TenancyModule],
})
export class PlatformAuthModule {}
