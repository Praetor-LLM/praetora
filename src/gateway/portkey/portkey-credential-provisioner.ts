import {
  type ByokProvider,
  type CredentialProvider,
  type CredentialProvisioner,
  CredentialProvisioningError,
  type ProvisionedCredential,
  type ProvisioningErrorKind,
  isSearchProvider,
} from '../credential-provisioner.js';
import { type Secret } from '../../config/index.js';
import { type PortkeyAdminClient, PortkeyAdminError } from './portkey-admin-client.js';

// Platform provider ID → Portkey ai_provider_id (gateway src/globals.ts provider constants).
const PORTKEY_AI_PROVIDER: Readonly<Record<ByokProvider, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  mistral: 'mistral-ai',
};

// Portkey names and slugs derive only from our opaque credential ID (ADR 0005 §4), so every step
// is addressable on retry and orphans are recognisable by the "cred-" prefix.
export function portkeySlug(credentialId: string): string {
  return `cred-${credentialId}`;
}

// BYOK provisioning with Integrations + Providers in the environment workspace (ADR 0005 §3):
// integration (holds the key) → workspace access → provider (what inference addresses).
// Each step tolerates "already exists" so an interrupted provisioning can simply be re-run.
export class PortkeyCredentialProvisioner implements CredentialProvisioner {
  constructor(private readonly admin: PortkeyAdminClient) {}

  // Search keys are LiteLLM only: whether Portkey can hold them is unverified (ADR 0032).
  supports(provider: CredentialProvider): boolean {
    return !isSearchProvider(provider);
  }

  async provision(
    input: { credentialId: string; provider: CredentialProvider; key: Secret },
    signal: AbortSignal,
  ): Promise<ProvisionedCredential> {
    const { provider } = input;
    if (isSearchProvider(provider)) throw new CredentialProvisioningError('rejected');
    const slug = portkeySlug(input.credentialId);
    await translate(async () => {
      try {
        await this.admin.createIntegration(
          { slug, name: slug, aiProviderId: PORTKEY_AI_PROVIDER[provider], key: input.key },
          signal,
        );
      } catch (err: unknown) {
        // A previous attempt may have created it. Re-apply the submitted key so the stored key
        // is always the one from this request.
        if (!(await existsAfterCreateFailure(err, () => this.admin.getIntegration(slug, signal)))) throw err;
        await this.admin.rotateIntegrationKey(slug, input.key, signal);
      }
      await this.admin.enableForWorkspace(slug, signal);
      try {
        await this.admin.createProvider({ slug, name: slug, integrationSlug: slug }, signal);
      } catch (err: unknown) {
        if (!(await existsAfterCreateFailure(err, () => this.admin.getProvider(slug, signal)))) throw err;
      }
    });
    return { gatewayReference: slug, keyHint: await this.keyHint(slug, signal) };
  }

  async rotate(
    input: { credentialId: string; provider: CredentialProvider; key: Secret },
    signal: AbortSignal,
  ): Promise<{ keyHint: string | undefined }> {
    const slug = portkeySlug(input.credentialId);
    await translate(() => this.admin.rotateIntegrationKey(slug, input.key, signal));
    return { keyHint: await this.keyHint(slug, signal) };
  }

  async deprovision(input: { credentialId: string; provider: CredentialProvider }, signal: AbortSignal): Promise<void> {
    const slug = portkeySlug(input.credentialId);
    // Provider first, then integration (ADR 0005 §5). Missing resources are fine.
    await translate(async () => {
      await this.admin.deleteProvider(slug, signal).catch(ignoreNotFound);
      await this.admin.deleteIntegration(slug, signal).catch(ignoreNotFound);
    });
  }

  // Best effort: the hint is cosmetic, so a failure to read it never fails the operation.
  private async keyHint(slug: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      return (await this.admin.getIntegration(slug, signal)).keyHint;
    } catch {
      return undefined;
    }
  }
}

// Portkey's status for a duplicate slug is not documented (409 or 400), so on a create failure
// of either kind we look the resource up before deciding.
async function existsAfterCreateFailure(err: unknown, lookup: () => Promise<unknown>): Promise<boolean> {
  if (!(err instanceof PortkeyAdminError) || (err.kind !== 'conflict' && err.kind !== 'invalid')) return false;
  try {
    await lookup();
    return true;
  } catch (lookupErr: unknown) {
    if (lookupErr instanceof PortkeyAdminError && lookupErr.kind === 'not_found') return false;
    throw lookupErr;
  }
}

function ignoreNotFound(err: unknown): void {
  if (!(err instanceof PortkeyAdminError && err.kind === 'not_found')) throw err;
}

async function translate<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err: unknown) {
    if (err instanceof PortkeyAdminError) throw new CredentialProvisioningError(kindFor(err), { cause: err });
    throw err;
  }
}

function kindFor(err: PortkeyAdminError): ProvisioningErrorKind {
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
