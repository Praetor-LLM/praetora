import { Inject, Injectable } from '@nestjs/common';
import {
  type DataPlaneContext,
  InferenceEngine,
  type MeteredOperation,
  type MeteredRun,
  type PolicySnapshotReader,
  SNAPSHOT_READER,
  SnapshotUnavailableError,
  type ScopeSnapshot,
  type StreamSession,
} from '../data-plane/index.js';
import { type RequestContext } from '../platform-auth/index.js';
import { AiError, type AIResponse } from './contracts/index.js';

// Control-plane entry to AI invocation (retrieval, the console Playground, jobs). It runs the
// data plane's engine in-process with the caller's compiled scope snapshot (ADR 0023), so every
// path applies the same policy, quotas and usage ledger as POST /v1/ai/invoke.
//
// Throws AiError, SnapshotUnavailableError or UsageBackpressureError (map with toHttpError).
@Injectable()
export class AiService {
  constructor(
    private readonly engine: InferenceEngine,
    @Inject(SNAPSHOT_READER) private readonly snapshots: PolicySnapshotReader,
  ) {}

  async invoke(context: RequestContext, rawRequest: unknown, signal?: AbortSignal): Promise<AIResponse> {
    const scope = await this.scope(context);
    return this.engine.invoke(dataPlaneContext(context), scope, rawRequest, signal);
  }

  async stream(context: RequestContext, rawRequest: unknown, signal?: AbortSignal): Promise<StreamSession> {
    const scope = await this.scope(context);
    return this.engine.stream(dataPlaneContext(context), scope, rawRequest, signal);
  }

  // Runs a non-model operation (web search, page fetching; ADR 0032) under the same policy, quotas
  // and ledger as a model call. `plan` picks the credential from the caller's compiled scope; what
  // it throws is a refusal made before anything is admitted or recorded.
  async metered<T>(
    context: RequestContext,
    plan: (scope: ScopeSnapshot) => MeteredOperation,
    run: (run: MeteredRun) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const scope = await this.scope(context);
    return this.engine.metered(dataPlaneContext(context), scope, plan(scope), run, signal);
  }

  // The context was validated by the platform guard (or the job rehydrator) against the live
  // tables; the snapshot must agree, or it is still being compiled.
  private async scope(context: RequestContext) {
    const scope = await this.snapshots.scope(context.productTenantId, context.customerTenantId);
    if (scope === undefined) throw new SnapshotUnavailableError();
    if (!scope.active) throw new AiError('policy_denied', 'The tenant is not active');
    return scope;
  }
}

function dataPlaneContext(context: RequestContext): DataPlaneContext {
  return {
    productTenantId: context.productTenantId,
    customerTenantId: context.customerTenantId,
    resourceScope: context.resourceScope,
    scopes: context.scopes,
    correlationId: context.correlationId,
    environment: context.environment,
    apiKeyId: context.principal.apiKeyId,
    actorId: context.actorId,
  };
}
