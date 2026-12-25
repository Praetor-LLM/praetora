import { Inject, Injectable } from '@nestjs/common';
import { and, gt, isNotNull } from 'drizzle-orm';
import { CredentialService } from '../credentials/index.js';
import { aiRequests } from '../data-plane/index.js';
import { DATABASE, type Database } from '../database/index.js';

// How far back the follower looks. Marking is idempotent, so rescanning the window is harmless.
const LOOKBACK_MS = 15 * 60_000;

// The data plane never writes credentials (ADR 0023). When the provider rejected a credential and
// the request gave up on it, the ledger row carries rejected_credential_id; this follower marks
// the credential invalid (and audits it), unless the credential changed after the request started
// (rotated or re-enabled in the meantime).
@Injectable()
export class CredentialRejectionFollower {
  private running: Promise<number> | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly credentials: CredentialService,
  ) {}

  run(now: Date = new Date()): Promise<number> {
    this.running ??= this.scan(now).finally(() => (this.running = undefined));
    return this.running;
  }

  private async scan(now: Date): Promise<number> {
    const rows = await this.db
      .select({
        credentialId: aiRequests.rejectedCredentialId,
        productTenantId: aiRequests.productTenantId,
        ownerCustomerId: aiRequests.rejectedCredentialOwnerCustomerId,
        correlationId: aiRequests.correlationId,
        startedAt: aiRequests.startedAt,
      })
      .from(aiRequests)
      .where(
        and(
          isNotNull(aiRequests.rejectedCredentialId),
          gt(aiRequests.completedAt, new Date(now.getTime() - LOOKBACK_MS)),
        ),
      );
    for (const row of rows) {
      await this.credentials.markInvalid(
        {
          credentialId: row.credentialId!,
          owner: { productTenantId: row.productTenantId, customerTenantId: row.ownerCustomerId, resourceScope: null },
        },
        row.correlationId,
        row.startedAt,
      );
    }
    return rows.length;
  }
}
