import { Inject, Injectable, Logger } from '@nestjs/common';
import { type FastifyRequest } from 'fastify';
import { getCorrelationId } from '../../common/http/correlation-id.js';
import { parseTenantClaims } from '../../common/tenant-claims.js';
import { APP_CONFIG, type AppConfig } from '../../config/index.js';
import { type ScopeSnapshot } from '../contracts/policy-snapshot.js';
import { AccessDeniedError, authenticate, type DataPlaneContext, resolveAccess } from '../core/access.js';
import { type PolicySnapshotReader } from '../core/ports.js';
import { type StageTimer } from '../core/stage-timer.js';
import { SNAPSHOT_READER } from '../data-plane.tokens.js';

// Authenticates a data-plane request with a product API key and resolves its tenant context from
// policy snapshots. Console sessions and every other credential are refused here: the console
// Playground calls the engine through the control plane (ADR 0023).
@Injectable()
export class DataPlaneAccess {
  private readonly logger = new Logger(DataPlaneAccess.name);

  constructor(
    @Inject(SNAPSHOT_READER) private readonly snapshots: PolicySnapshotReader,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async authorize(
    req: FastifyRequest,
    timer: StageTimer,
    requiredScope = 'ai:invoke',
  ): Promise<{ context: DataPlaneContext; scope: ScopeSnapshot }> {
    const environment = this.config.platformEnvironment;
    const key = await timer.time('auth', () => authenticate(this.snapshots, req.headers.authorization, environment));
    // Header names are reported on failure, values never.
    const claims = parseTenantClaims(req.headers);
    try {
      return await timer.time('snapshot', () =>
        resolveAccess(this.snapshots, key, claims, getCorrelationId(req) ?? 'unknown', environment, requiredScope),
      );
    } catch (err: unknown) {
      if (err instanceof AccessDeniedError && err.reason !== undefined) {
        this.logger.warn({ apiKeyId: key.keyId, reason: err.reason }, 'Tenant context rejected');
      }
      throw err;
    }
  }
}
