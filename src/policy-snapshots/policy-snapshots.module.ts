import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CredentialsModule } from '../credentials/index.js';
import { ModelPolicyModule } from '../model-policy/index.js';
import { CredentialRejectionFollower } from './credential-rejection-follower.js';
import { SnapshotCompiler } from './snapshot-compiler.js';
import { SnapshotDrainInterceptor } from './snapshot-drain.interceptor.js';
import { SnapshotFeed } from './snapshot-feed.js';

// Control plane side of ADR 0023: compiles configuration into policy snapshots for the data plane
// and applies the data plane's credential rejections. Reads other modules' data only through
// their repositories, bound to the compile transaction.
@Module({
  imports: [ModelPolicyModule, CredentialsModule],
  providers: [
    SnapshotCompiler,
    CredentialRejectionFollower,
    SnapshotFeed,
    { provide: APP_INTERCEPTOR, useClass: SnapshotDrainInterceptor },
  ],
  exports: [SnapshotCompiler, CredentialRejectionFollower],
})
export class PolicySnapshotsModule {}
