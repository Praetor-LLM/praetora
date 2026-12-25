import {
  type ByokProvider,
  type CredentialProvider,
  type CredentialProvisioner,
  CredentialProvisioningError,
  type ProvisionedCredential,
  type ProvisioningErrorKind,
  isSearchProvider,
  type SearchProvider,
} from '../credential-provisioner.js';
import { type Secret } from '../../config/index.js';
import { type LiteLlmAdminClient, LiteLlmAdminError } from './litellm-admin-client.js';

// Platform provider ID → LiteLLM provider prefix (litellm/types/utils.py LlmProviders, v1.113.2).
// "google" is Google AI Studio (Gemini API keys), which LiteLLM calls "gemini".
const LITELLM_PROVIDER: Readonly<Record<ByokProvider, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'gemini',
  mistral: 'mistral',
};

// Platform search provider → LiteLLM search_provider (types/utils.py SearchProviders, v1.113.2).
const LITELLM_SEARCH_PROVIDER: Readonly<Record<SearchProvider, string>> = { brave: 'brave', tavily: 'tavily' };

// The credential name, model id and model group prefix all derive only from our opaque
// credential ID (ADR 0024 §3), so every step is addressable on retry and orphans are
// recognisable by the "cred-" prefix.
export function liteLlmReference(credentialId: string): string {
  return `cred-${credentialId}`;
}

// BYOK provisioning on a self-hosted LiteLLM proxy (ADR 0024): a named credential holds the key,
// and a database-stored wildcard deployment references it. Each step tolerates "already exists"
// so an interrupted provisioning can simply be re-run.
export class LiteLlmCredentialProvisioner implements CredentialProvisioner {
  constructor(private readonly admin: LiteLlmAdminClient) {}

  supports(): boolean {
    return true;
  }

  async provision(
    input: { credentialId: string; provider: CredentialProvider; key: Secret },
    signal: AbortSignal,
  ): Promise<ProvisionedCredential> {
    const reference = liteLlmReference(input.credentialId);
    if (isSearchProvider(input.provider)) {
      return {
        gatewayReference: reference,
        keyHint: await this.putSearchTool(reference, input.provider, input.key, signal),
      };
    }
    const provider = LITELLM_PROVIDER[input.provider];
    await translate(async () => {
      try {
        await this.admin.createCredential({ name: reference, provider, key: input.key }, signal);
      } catch (err: unknown) {
        // A previous attempt created it. Re-apply the submitted key so the stored key is always
        // the one from this request.
        if (!(err instanceof LiteLlmAdminError && err.kind === 'conflict')) throw err;
        await this.admin.updateCredentialKey(reference, input.key, signal);
      }
      // LiteLLM does not report a duplicate model id distinctly (it answers 500), so look first.
      if (!(await this.admin.modelExists(reference, signal))) {
        await this.admin.createWildcardModel({ id: reference, provider, credentialName: reference }, signal);
      }
    });
    return { gatewayReference: reference, keyHint: await this.keyHint(reference, signal) };
  }

  async rotate(
    input: { credentialId: string; provider: CredentialProvider; key: Secret },
    signal: AbortSignal,
  ): Promise<{ keyHint: string | undefined }> {
    const reference = liteLlmReference(input.credentialId);
    if (isSearchProvider(input.provider)) {
      return { keyHint: await this.putSearchTool(reference, input.provider, input.key, signal) };
    }
    await translate(() => this.admin.updateCredentialKey(reference, input.key, signal));
    return { keyHint: await this.keyHint(reference, signal) };
  }

  async deprovision(input: { credentialId: string; provider: CredentialProvider }, signal: AbortSignal): Promise<void> {
    const reference = liteLlmReference(input.credentialId);
    if (isSearchProvider(input.provider)) {
      await translate(async () => {
        for (const tool of await this.admin.findSearchTools(reference, signal)) {
          await this.admin.deleteSearchTool(tool.id, signal).catch(ignoreNotFound);
        }
      });
      return;
    }
    // Deployment first, then the credential it references. Missing resources are fine.
    await translate(async () => {
      if (await this.admin.modelExists(reference, signal)) await this.admin.deleteModel(reference, signal);
      await this.admin.deleteCredential(reference, signal).catch(ignoreNotFound);
    });
  }

  // A search key is one LiteLLM search tool named after the credential (ADR 0032). LiteLLM answers
  // 500 for a duplicate name, so look first; an update replaces the whole tool definition, so
  // create and rotate are the same idempotent write.
  private async putSearchTool(
    reference: string,
    provider: SearchProvider,
    key: Secret,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    await translate(async () => {
      const tool = { name: reference, provider: LITELLM_SEARCH_PROVIDER[provider], key };
      const [existing] = await this.admin.findSearchTools(reference, signal);
      if (existing === undefined) await this.admin.createSearchTool(tool, signal);
      else await this.admin.updateSearchTool(existing.id, tool, signal);
    });
    try {
      return (await this.admin.findSearchTools(reference, signal))[0]?.keyHint;
    } catch {
      return undefined;
    }
  }

  // Best effort: the hint is cosmetic, so a failure to read it never fails the operation.
  private async keyHint(reference: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      return await this.admin.getCredentialKeyHint(reference, signal);
    } catch {
      return undefined;
    }
  }
}

function ignoreNotFound(err: unknown): void {
  if (!(err instanceof LiteLlmAdminError && err.kind === 'not_found')) throw err;
}

async function translate<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err: unknown) {
    if (err instanceof LiteLlmAdminError) throw new CredentialProvisioningError(kindFor(err), { cause: err });
    throw err;
  }
}

function kindFor(err: LiteLlmAdminError): ProvisioningErrorKind {
  switch (err.kind) {
    case 'unauthorized':
    case 'rate_limited':
    case 'unavailable':
    case 'malformed':
      return err.kind;
    default:
      return 'rejected';
  }
}
