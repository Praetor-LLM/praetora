// Gateway adapters live under src/gateway/<adapter>/. Only this module may import adapter
// internals (ESLint boundary for src/gateway/portkey and src/gateway/litellm, ADR 0004, ADR 0024).
export {
  BYOK_PROVIDERS,
  type ByokProvider,
  CREDENTIAL_PROVIDERS,
  CREDENTIAL_PROVISIONER,
  type CredentialProvider,
  type CredentialProvisioner,
  CredentialProvisioningError,
  type ProvisionedCredential,
  isSearchProvider,
  type ProvisioningErrorKind,
  SEARCH_PROVIDERS,
  type SearchProvider,
} from './credential-provisioner.js';
export { FakeCredentialProvisioner } from './fake/fake-credential-provisioner.js';
export { FakeSearchAdapter } from './fake/fake-search-adapter.js';
export { FakeGatewayAdapter } from './fake/fake-gateway-adapter.js';
export {
  GATEWAY_ADAPTER,
  type GatewayAdapter,
  type GatewayInput,
  type GatewayInvocation,
  type GatewayRequestMetadata,
  type GatewayResult,
  type GatewayStreamChunk,
} from './gateway-adapter.js';
export {
  createCredentialProvisioner,
  createGatewayAdapter,
  createSearchAdapter,
  GatewayModule,
} from './gateway.module.js';
export {
  SEARCH_ADAPTER,
  SEARCH_FRESHNESS,
  type SearchAdapter,
  type SearchFreshness,
  type SearchHit,
  type SearchInvocation,
  type SearchOption,
  type SearchOutcome,
} from './search-adapter.js';
