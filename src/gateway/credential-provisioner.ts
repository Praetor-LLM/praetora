import { type Secret } from '../config/index.js';

// Provider IDs that can be configured with a plain API key (BYOK). Platform provider IDs are the
// prefix of platform model IDs ("openai/gpt-4o-mini"). Providers that need structured
// configuration (Azure, Bedrock, Vertex) are not supported.
export const BYOK_PROVIDERS = ['openai', 'anthropic', 'google', 'mistral'] as const;
export type ByokProvider = (typeof BYOK_PROVIDERS)[number];

// Web search vendors a customer or product can bring a key for (ADR 0032). Same lifecycle and
// storage rules as model keys; they serve no models. In order of preference when a scope has more
// than one.
export const SEARCH_PROVIDERS = ['brave', 'tavily'] as const;
export type SearchProvider = (typeof SEARCH_PROVIDERS)[number];

export const CREDENTIAL_PROVIDERS = [...BYOK_PROVIDERS, ...SEARCH_PROVIDERS] as const;
export type CredentialProvider = (typeof CREDENTIAL_PROVIDERS)[number];

export function isSearchProvider(provider: string): provider is SearchProvider {
  return (SEARCH_PROVIDERS as readonly string[]).includes(provider);
}

export type ProvisioningErrorKind =
  | 'unauthorized' // the platform's own gateway credential is invalid or lacks a scope
  | 'rate_limited'
  | 'unavailable' // gateway down, network, timeout
  | 'rejected' // the gateway refused the request (unexpected; treat as a platform bug)
  | 'malformed';

// Safe to log and to map to an HTTP status: carries the kind only, never keys or gateway bodies.
export class CredentialProvisioningError extends Error {
  constructor(
    readonly kind: ProvisioningErrorKind,
    options?: { cause?: unknown },
  ) {
    super(`Credential provisioning failed: ${kind}`, options);
    this.name = 'CredentialProvisioningError';
  }

  get retryable(): boolean {
    return this.kind === 'rate_limited' || this.kind === 'unavailable';
  }
}

export interface ProvisionedCredential {
  // Opaque reference the active GatewayAdapter understands (Portkey: provider slug; LiteLLM:
  // model group prefix).
  readonly gatewayReference: string;
  // Last four characters of the key as reported by the gateway, if available.
  readonly keyHint: string | undefined;
}

// Port for storing provider keys with the gateway (ADR 0005). The application database never
// holds the key: it goes straight from the request to the gateway and is then dropped.
// Every operation is idempotent per credentialId so a failed or interrupted call can be retried.
export interface CredentialProvisioner {
  // Whether the active gateway can hold keys for this provider. Checked before anything is stored.
  supports(provider: CredentialProvider): boolean;
  // Creates (or completes a partially created) gateway credential holding `key`.
  provision(
    input: { credentialId: string; provider: CredentialProvider; key: Secret },
    signal: AbortSignal,
  ): Promise<ProvisionedCredential>;
  // Replaces the key; the gateway reference stays stable.
  rotate(
    input: { credentialId: string; provider: CredentialProvider; key: Secret },
    signal: AbortSignal,
  ): Promise<{ keyHint: string | undefined }>;
  // Removes everything provisioned for the credential. Succeeds if nothing exists.
  deprovision(input: { credentialId: string; provider: CredentialProvider }, signal: AbortSignal): Promise<void>;
}

export const CREDENTIAL_PROVISIONER = Symbol('CREDENTIAL_PROVISIONER');
