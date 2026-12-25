import { Injectable } from '@nestjs/common';
import { type Secret } from '../../config/index.js';
import {
  type CredentialProvider,
  type CredentialProvisioner,
  CredentialProvisioningError,
  type ProvisionedCredential,
  type ProvisioningErrorKind,
} from '../credential-provisioner.js';

type Operation = 'provision' | 'rotate' | 'deprovision';

interface FakeGatewayCredential {
  readonly provider: CredentialProvider;
  keyHint: string;
  rotations: number;
}

// In-memory CredentialProvisioner for tests and local development. Keeps only the last four
// characters of each key. Failures can be injected per operation to exercise partial-failure
// and retry paths; `partial` simulates a provision that stored the key but did not finish.
@Injectable()
export class FakeCredentialProvisioner implements CredentialProvisioner {
  readonly credentials = new Map<string, FakeGatewayCredential>();
  readonly calls: { operation: Operation; credentialId: string }[] = [];
  private readonly failures: { operation: Operation; kind: ProvisioningErrorKind; partial: boolean }[] = [];

  failNext(operation: Operation, kind: ProvisioningErrorKind, options: { partial?: boolean } = {}): void {
    this.failures.push({ operation, kind, partial: options.partial ?? false });
  }

  supports(): boolean {
    return true;
  }

  provision(
    input: { credentialId: string; provider: CredentialProvider; key: Secret },
    signal: AbortSignal,
  ): Promise<ProvisionedCredential> {
    return this.run('provision', input.credentialId, signal, () => {
      this.credentials.set(input.credentialId, { provider: input.provider, keyHint: hint(input.key), rotations: 0 });
      return { gatewayReference: `fake-${input.credentialId}`, keyHint: hint(input.key) };
    });
  }

  rotate(
    input: { credentialId: string; provider: CredentialProvider; key: Secret },
    signal: AbortSignal,
  ): Promise<{ keyHint: string | undefined }> {
    return this.run('rotate', input.credentialId, signal, () => {
      const existing = this.credentials.get(input.credentialId);
      if (existing === undefined) throw new CredentialProvisioningError('rejected');
      existing.keyHint = hint(input.key);
      existing.rotations += 1;
      return { keyHint: existing.keyHint };
    });
  }

  deprovision(input: { credentialId: string; provider: CredentialProvider }, signal: AbortSignal): Promise<void> {
    return this.run('deprovision', input.credentialId, signal, () => {
      this.credentials.delete(input.credentialId);
    });
  }

  private run<T>(operation: Operation, credentialId: string, signal: AbortSignal, apply: () => T): Promise<T> {
    this.calls.push({ operation, credentialId });
    signal.throwIfAborted();
    const index = this.failures.findIndex((f) => f.operation === operation);
    if (index >= 0) {
      const [failure] = this.failures.splice(index, 1);
      if (failure!.partial) apply();
      return Promise.reject(new CredentialProvisioningError(failure!.kind));
    }
    return Promise.resolve(apply());
  }
}

function hint(key: Secret): string {
  return key.reveal().slice(-4);
}
