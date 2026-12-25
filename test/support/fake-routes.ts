import { type AIModel, type GatewayRoute } from '../../src/ai/contracts/index.js';

// A GatewayRoute for FakeGatewayAdapter. The model name selects the fake behaviour
// (see src/gateway/fake/fake-gateway-adapter.ts).
export function fakeRoute(
  modelName: string,
  capabilities: AIModel['capabilities'] = ['chat', 'embeddings', 'structured_output'],
  status: AIModel['status'] = 'active',
): GatewayRoute {
  return {
    model: { id: `fake/${modelName}`, provider: 'fake', capabilities, status, limits: { embeddingDimensions: 8 } },
    credential: {
      credentialId: 'cred-1',
      mode: 'customer_byok',
      owner: { productTenantId: 'p1', customerTenantId: null, resourceScope: null },
      gatewayReference: 'opaque-gateway-ref-123',
    },
  };
}
