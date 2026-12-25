import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { CREDENTIAL_PROVISIONER, type CredentialProvisioner } from './credential-provisioner.js';
import { FakeCredentialProvisioner } from './fake/fake-credential-provisioner.js';
import { FakeGatewayAdapter } from './fake/fake-gateway-adapter.js';
import { FakeSearchAdapter } from './fake/fake-search-adapter.js';
import { GATEWAY_ADAPTER, type GatewayAdapter } from './gateway-adapter.js';
import { LiteLlmAdminClient } from './litellm/litellm-admin-client.js';
import { LiteLlmCredentialProvisioner } from './litellm/litellm-credential-provisioner.js';
import { LiteLlmGatewayAdapter } from './litellm/litellm-gateway-adapter.js';
import { LiteLlmSearchAdapter } from './litellm/litellm-search-adapter.js';
import { PortkeyAdminClient } from './portkey/portkey-admin-client.js';
import { PortkeyCredentialProvisioner } from './portkey/portkey-credential-provisioner.js';
import { PortkeyGatewayAdapter } from './portkey/portkey-gateway-adapter.js';
import { SEARCH_ADAPTER, type SearchAdapter, UnsupportedSearchAdapter } from './search-adapter.js';

export function createGatewayAdapter(config: AppConfig): GatewayAdapter {
  const gateway = config.aiGateway;
  switch (gateway.kind) {
    case 'portkey':
      return new PortkeyGatewayAdapter({
        baseUrl: gateway.baseUrl,
        inferenceApiKey: gateway.inferenceApiKey,
        requestTimeoutMs: gateway.requestTimeoutMs,
        storeContent: gateway.storeContent,
      });
    case 'litellm':
      return new LiteLlmGatewayAdapter({
        baseUrl: gateway.baseUrl,
        inferenceApiKey: gateway.inferenceApiKey,
        requestTimeoutMs: gateway.requestTimeoutMs,
      });
    case 'fake':
      return new FakeGatewayAdapter(config.nodeEnv === 'test');
  }
}

export function createCredentialProvisioner(config: AppConfig): CredentialProvisioner {
  const gateway = config.aiGateway;
  switch (gateway.kind) {
    case 'portkey':
      return new PortkeyCredentialProvisioner(
        new PortkeyAdminClient({
          baseUrl: gateway.baseUrl,
          apiKey: gateway.provisioningApiKey,
          workspaceId: gateway.workspaceId,
        }),
      );
    case 'litellm':
      return new LiteLlmCredentialProvisioner(
        new LiteLlmAdminClient({ baseUrl: gateway.baseUrl, apiKey: gateway.provisioningApiKey }),
      );
    case 'fake':
      return new FakeCredentialProvisioner();
  }
}

export function createSearchAdapter(config: AppConfig): SearchAdapter {
  const gateway = config.aiGateway;
  switch (gateway.kind) {
    case 'portkey':
      return new UnsupportedSearchAdapter();
    case 'litellm':
      return new LiteLlmSearchAdapter({
        baseUrl: gateway.baseUrl,
        inferenceApiKey: gateway.inferenceApiKey,
        requestTimeoutMs: gateway.requestTimeoutMs,
      });
    case 'fake':
      return new FakeSearchAdapter(config.nodeEnv === 'test');
  }
}

// Binds GATEWAY_ADAPTER, SEARCH_ADAPTER and CREDENTIAL_PROVISIONER from configuration (AI_GATEWAY): Portkey or
// LiteLLM (ADR 0024) in production, the fakes elsewhere unless configured. Consumers inject the tokens, never a
// concrete adapter.
@Module({
  providers: [
    { provide: GATEWAY_ADAPTER, useFactory: createGatewayAdapter, inject: [APP_CONFIG] },
    { provide: SEARCH_ADAPTER, useFactory: createSearchAdapter, inject: [APP_CONFIG] },
    { provide: CREDENTIAL_PROVISIONER, useFactory: createCredentialProvisioner, inject: [APP_CONFIG] },
  ],
  exports: [GATEWAY_ADAPTER, SEARCH_ADAPTER, CREDENTIAL_PROVISIONER],
})
export class GatewayModule {}
