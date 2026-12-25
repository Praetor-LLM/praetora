import { type INestApplication } from '@nestjs/common';
import { type PostgresUsageLedger, USAGE_LEDGER } from '../../src/data-plane/index.js';
import { CredentialRejectionFollower, SnapshotCompiler } from '../../src/policy-snapshots/index.js';

// The data plane writes usage asynchronously and the control plane follows it (ADR 0023). Tests
// that read the ledger, counters or follower effects right after a request call this first:
// flush the usage writer, run the credential-rejection follower, recompile dirty snapshots.
export async function settle(app: INestApplication): Promise<void> {
  await app.get<PostgresUsageLedger>(USAGE_LEDGER).flush();
  await app.get(CredentialRejectionFollower).run();
  await app.get(SnapshotCompiler).drain();
}
