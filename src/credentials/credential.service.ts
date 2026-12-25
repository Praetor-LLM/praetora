import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { type AICredentialRef } from '../ai/contracts/index.js';
import { AuditEventRepository, type AuditOutcome } from '../audit/index.js';
import { type ApiErrorPayload } from '../common/http/api-error.js';
import { type Secret } from '../config/index.js';
import {
  CREDENTIAL_PROVISIONER,
  type CredentialProvider,
  type CredentialProvisioner,
  CredentialProvisioningError,
  type ProvisioningErrorKind,
} from '../gateway/index.js';
import { platformMetrics } from '../observability/telemetry/telemetry.js';
import { type RequestContext } from '../platform-auth/index.js';
import {
  AuthorizationService,
  type PlatformAction,
  tenantScopeFromContext,
  type AdministrativeReportScope,
  type TenantScope,
  trustedStoredScope,
} from '../tenancy/index.js';
import { CredentialRepository, type CredentialStatus, type StoredCredential } from './credential.repository.js';

// Gateway calls for one lifecycle step are bounded independently of the HTTP request.
const GATEWAY_TIMEOUT_MS = 60_000;
// A `provisioning` row older than this belongs to an interrupted request and may be retried.
export const STALE_PROVISIONING_MS = 5 * 60_000;
// `failed` rows (and whatever partial gateway state they left) are cleaned up after this.
export const FAILED_RETENTION_MS = 24 * 60 * 60_000;

// Typed, safe reasons stored in last_error_code and returned to callers.
export type CredentialErrorCode =
  `provisioning_${ProvisioningErrorKind}` | 'provisioning_interrupted' | 'provider_rejected_key';

export interface CreateCredentialInput {
  readonly provider: CredentialProvider;
  readonly apiKey: Secret;
  readonly defaultModel: string | null;
}

export interface ReconcileReport {
  readonly markedFailed: number;
  readonly deprovisioned: number;
  readonly errors: number;
}

// BYOK credential lifecycle (ADR 0005/0006). The submitted key goes from the request
// straight to the gateway (CredentialProvisioner) and is never stored, logged, audited or
// returned. The database keeps the opaque gateway reference and safe metadata only.
//
// States: provisioning → active ⇄ disabled; active → invalid (provider rejected the key on use)
// → active after rotation; provisioning → failed (retry by creating again); any → deleting → gone.
@Injectable()
export class CredentialService {
  private readonly logger = new Logger(CredentialService.name);

  constructor(
    private readonly repository: CredentialRepository,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditEventRepository,
    @Inject(CREDENTIAL_PROVISIONER) private readonly provisioner: CredentialProvisioner,
  ) {}

  // Platform administration only (ADR 0020): counts by status, all tenants or one product.
  statusCounts(scope: AdministrativeReportScope): Promise<Record<string, number>> {
    return this.repository.statusCounts(scope);
  }

  async list(ctx: RequestContext): Promise<StoredCredential[]> {
    const scope = await this.ownerScope(ctx, 'credentials:read');
    return this.repository.list(scope);
  }

  async get(ctx: RequestContext, id: string): Promise<StoredCredential> {
    return this.load(ctx, id, 'credentials:read');
  }

  async create(ctx: RequestContext, input: CreateCredentialInput): Promise<StoredCredential> {
    const scope = await this.ownerScope(ctx, 'credentials:manage');
    if (!this.provisioner.supports(input.provider)) {
      const payload: ApiErrorPayload = {
        code: 'credential_provider_not_supported',
        message: 'This deployment cannot store keys for this provider',
      };
      throw new UnprocessableEntityException(payload);
    }
    const row =
      (await this.repository.insertProvisioning(scope, {
        provider: input.provider,
        mode: 'customer_byok',
        defaultModel: input.defaultModel,
      })) ?? (await this.reclaimForRetry(scope, input));

    let provisioned;
    try {
      provisioned = await this.provisioner.provision(
        { credentialId: row.id, provider: input.provider, key: input.apiKey },
        AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      );
    } catch (err: unknown) {
      const kind = provisioningKind(err);
      await this.repository.transition(scope, row.id, ['provisioning'], {
        status: 'failed',
        lastErrorCode: `provisioning_${kind}`,
      });
      await this.record(ctx, scope, 'credential.created', row, 'failure', { reason: `provisioning_${kind}` });
      throw gatewayException(kind, err);
    }

    const active = await this.repository.transition(scope, row.id, ['provisioning'], {
      status: 'active',
      gatewayReference: provisioned.gatewayReference,
      keyHint: provisioned.keyHint ?? null,
      lastErrorCode: null,
    });
    if (active === undefined) throw stateConflict();
    await this.record(ctx, scope, 'credential.created', active, 'success');
    return active;
  }

  async rotate(ctx: RequestContext, id: string, apiKey: Secret): Promise<StoredCredential> {
    const current = await this.load(ctx, id, 'credentials:manage');
    const rotatable: CredentialStatus[] = ['active', 'invalid', 'disabled'];
    if (!rotatable.includes(current.status)) throw stateConflict();
    const scope = tenantScopeFromContext(ctx);

    let result;
    try {
      result = await this.provisioner.rotate(
        { credentialId: id, provider: current.provider, key: apiKey },
        AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      );
    } catch (err: unknown) {
      const kind = provisioningKind(err);
      await this.record(ctx, scope, 'credential.rotated', current, 'failure', { reason: `provisioning_${kind}` });
      throw gatewayException(kind, err);
    }
    // A new key clears an `invalid` state; a disabled credential stays disabled.
    const updated = await this.repository.transition(scope, id, rotatable, {
      ...(current.status === 'invalid' && { status: 'active' }),
      keyHint: result.keyHint ?? null,
      lastErrorCode: null,
      rotatedAt: new Date(),
      // The new key may belong to another provider organization: the attestation does not carry over.
      zeroRetentionAttestedAt: null,
      zeroRetentionAttestedBy: null,
    });
    if (updated === undefined) throw stateConflict();
    await this.record(ctx, scope, 'credential.rotated', updated, 'success');
    return updated;
  }

  // The owner confirms that zero data retention is enabled on the provider account behind this
  // key (ADR 0027). The platform cannot verify it; the audit event records who said so and when.
  async attestZeroRetention(ctx: RequestContext, id: string): Promise<StoredCredential> {
    const current = await this.load(ctx, id, 'credentials:manage');
    if (current.status !== 'active') throw stateConflict();
    const scope = tenantScopeFromContext(ctx);
    const updated = await this.repository.transition(scope, id, ['active'], {
      zeroRetentionAttestedAt: new Date(),
      zeroRetentionAttestedBy: ctx.actorId,
    });
    if (updated === undefined) throw stateConflict();
    await this.record(ctx, scope, 'credential.zero_retention_attested', updated, 'success');
    return updated;
  }

  async revokeZeroRetention(ctx: RequestContext, id: string): Promise<StoredCredential> {
    const current = await this.load(ctx, id, 'credentials:manage');
    const scope = tenantScopeFromContext(ctx);
    const updated = await this.repository.transition(scope, id, [current.status], {
      zeroRetentionAttestedAt: null,
      zeroRetentionAttestedBy: null,
    });
    if (updated === undefined) throw stateConflict();
    await this.record(ctx, scope, 'credential.zero_retention_revoked', updated, 'success');
    return updated;
  }

  async disable(ctx: RequestContext, id: string): Promise<StoredCredential> {
    return this.simpleTransition(ctx, id, ['active', 'invalid'], 'disabled', 'credential.disabled');
  }

  async enable(ctx: RequestContext, id: string): Promise<StoredCredential> {
    return this.simpleTransition(ctx, id, ['disabled'], 'active', 'credential.enabled');
  }

  // Removes the gateway credential, then the row. Interrupted deletions stay in `deleting` and
  // are resumed by calling delete again or by reconciliation.
  async delete(ctx: RequestContext, id: string): Promise<void> {
    const current = await this.load(ctx, id, 'credentials:manage');
    const scope = tenantScopeFromContext(ctx);
    if (current.status === 'provisioning' && !isStale(current)) throw stateConflict();
    const deleting =
      current.status === 'deleting'
        ? current
        : await this.repository.transition(scope, id, [current.status], { status: 'deleting' });
    if (deleting === undefined) throw stateConflict();
    try {
      await this.provisioner.deprovision(
        { credentialId: id, provider: deleting.provider },
        AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      );
    } catch (err: unknown) {
      const kind = provisioningKind(err);
      await this.repository.transition(scope, id, ['deleting'], { lastErrorCode: `provisioning_${kind}` });
      await this.record(ctx, scope, 'credential.deleted', deleting, 'failure', { reason: `provisioning_${kind}` });
      throw gatewayException(kind, err);
    }
    await this.repository.deleteDeprovisioned(scope, id);
    await this.record(ctx, scope, 'credential.deleted', deleting, 'success');
  }

  // Called by the inference path when the provider rejects the key. No key
  // validation happens at creation; this is where a bad key shows up.
  // `unchangedSince`: the time the rejection was observed; a credential updated (rotated,
  // re-enabled) after that is left alone, so a late report cannot invalidate a fixed key.
  async markInvalid(
    credential: Pick<AICredentialRef, 'credentialId' | 'owner'>,
    correlationId: string,
    unchangedSince?: Date,
  ): Promise<void> {
    const scope = trustedStoredScope(credential.owner);
    const updated = await this.repository.transition(
      scope,
      credential.credentialId,
      ['active'],
      { status: 'invalid', lastErrorCode: 'provider_rejected_key' },
      unchangedSince,
    );
    if (updated === undefined) return;
    await this.audit.append(scope, {
      action: 'credential.marked_invalid',
      targetType: 'credential',
      targetId: updated.id,
      outcome: 'success',
      actorId: null,
      apiKeyId: null,
      correlationId,
      metadata: { provider: updated.provider },
    });
  }

  // The active credential an owner has for a provider, as the routing reference. Routing
  // decides which owner's credential a request may use.
  async findActive(scope: TenantScope, provider: CredentialProvider): Promise<AICredentialRef | undefined> {
    const credential = await this.repository.findByProvider(scope, provider);
    if (credential?.status !== 'active' || credential.gatewayReference === null) return undefined;
    return {
      credentialId: credential.id,
      mode: credential.mode,
      owner: credential.owner,
      gatewayReference: credential.gatewayReference,
      ...(credential.rotatedAt !== null && { rotatedAt: credential.rotatedAt }),
    };
  }

  // Platform maintenance (operator CLI): marks interrupted provisioning as failed, and removes
  // gateway state for credentials stuck in `deleting` or left `failed` past retention.
  async reconcile(now: Date = new Date()): Promise<ReconcileReport> {
    let markedFailed = 0;
    let deprovisioned = 0;
    let errors = 0;
    const stale = await this.repository.listStuck(['provisioning'], new Date(now.getTime() - STALE_PROVISIONING_MS));
    for (const row of stale) {
      const updated = await this.repository.transition(trustedStoredScope(row.owner), row.id, ['provisioning'], {
        status: 'failed',
        lastErrorCode: 'provisioning_interrupted',
      });
      if (updated !== undefined) markedFailed++;
    }
    const doomed = [
      ...(await this.repository.listStuck(['deleting'], new Date(now.getTime() - 60_000))),
      ...(await this.repository.listStuck(['failed'], new Date(now.getTime() - FAILED_RETENTION_MS))),
    ];
    for (const row of doomed) {
      const scope = trustedStoredScope(row.owner);
      try {
        if (row.status === 'failed') {
          const moved = await this.repository.transition(scope, row.id, ['failed'], { status: 'deleting' });
          if (moved === undefined) continue;
        }
        await this.provisioner.deprovision(
          { credentialId: row.id, provider: row.provider },
          AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
        );
        await this.repository.deleteDeprovisioned(scope, row.id);
        deprovisioned++;
      } catch (err: unknown) {
        errors++;
        this.logger.warn({ credentialId: row.id, kind: provisioningKind(err) }, 'Credential reconciliation failed');
      }
    }
    return { markedFailed, deprovisioned, errors };
  }

  // A retry of create: the owner already has a row for this provider. Only a failed or an
  // interrupted (stale) provisioning may be retried; it keeps its ID, so gateway provisioning is
  // idempotent. Anything else is a conflict: use rotate to change the key.
  private async reclaimForRetry(scope: TenantScope, input: CreateCredentialInput): Promise<StoredCredential> {
    const existing = await this.repository.findByProvider(scope, input.provider);
    const retryable =
      existing !== undefined &&
      (existing.status === 'failed' || (existing.status === 'provisioning' && isStale(existing)));
    if (!retryable) {
      const payload: ApiErrorPayload = {
        code: 'credential_exists',
        message: 'A credential for this provider already exists; rotate it to change the key',
      };
      throw new ConflictException(payload);
    }
    const reclaimed = await this.repository.transition(scope, existing.id, [existing.status], {
      status: 'provisioning',
      defaultModel: input.defaultModel,
      lastErrorCode: null,
    });
    if (reclaimed === undefined) throw stateConflict();
    return reclaimed;
  }

  private async simpleTransition(
    ctx: RequestContext,
    id: string,
    from: CredentialStatus[],
    to: CredentialStatus,
    action: string,
  ): Promise<StoredCredential> {
    const current = await this.load(ctx, id, 'credentials:manage');
    if (!from.includes(current.status)) throw stateConflict();
    const scope = tenantScopeFromContext(ctx);
    const updated = await this.repository.transition(scope, id, from, { status: to });
    if (updated === undefined) throw stateConflict();
    await this.record(ctx, scope, action, updated, 'success');
    return updated;
  }

  // Loads a credential in the caller's exact scope and checks the action against its owner.
  // Credentials of other products, customers or levels are indistinguishable from missing ones.
  private async load(ctx: RequestContext, id: string, action: PlatformAction): Promise<StoredCredential> {
    const scope = await this.ownerScope(ctx, action);
    const credential = await this.repository.get(scope, id);
    if (credential === undefined) {
      const payload: ApiErrorPayload = { code: 'not_found', message: 'Resource not found' };
      throw new NotFoundException(payload);
    }
    await this.authz.authorizeOrThrow(ctx, action, credential.owner);
    return credential;
  }

  // Credentials are owned by the caller's product or customer tenant (ADR 0006), never a
  // resource scope, and only ever in the caller's own trusted scope.
  private async ownerScope(ctx: RequestContext, action: PlatformAction): Promise<TenantScope> {
    await this.authz.authorizeOrThrow(ctx, action);
    if (ctx.resourceScope !== null) {
      const payload: ApiErrorPayload = {
        code: 'credential_scope_not_supported',
        message: 'Credentials are managed at product or customer tenant level, not for a resource scope',
      };
      throw new BadRequestException(payload);
    }
    return tenantScopeFromContext(ctx);
  }

  private async record(
    ctx: RequestContext,
    scope: TenantScope,
    action: string,
    credential: StoredCredential,
    outcome: AuditOutcome,
    extra: Record<string, string> = {},
  ): Promise<void> {
    await this.audit.append(scope, {
      action,
      targetType: 'credential',
      targetId: credential.id,
      outcome,
      actorId: ctx.actorId,
      apiKeyId: ctx.principal.apiKeyId,
      correlationId: ctx.correlationId,
      metadata: { provider: credential.provider, mode: credential.mode, ...extra },
    });
  }
}

function isStale(credential: StoredCredential): boolean {
  return Date.now() - credential.updatedAt.getTime() > STALE_PROVISIONING_MS;
}

function provisioningKind(err: unknown): ProvisioningErrorKind {
  // Anything other than a typed provisioning error (timeouts, aborts) is treated as unavailable.
  return err instanceof CredentialProvisioningError ? err.kind : 'unavailable';
}

function stateConflict(): ConflictException {
  const payload: ApiErrorPayload = {
    code: 'credential_state_conflict',
    message: 'The credential is not in a state that allows this operation',
  };
  return new ConflictException(payload);
}

// Gateway failures: retryable ones are 503 with retryable=true; the rest are platform-side
// problems (our gateway key, an unexpected rejection) reported as 502. Never the gateway body.
function gatewayException(kind: ProvisioningErrorKind, cause: unknown): HttpException {
  platformMetrics.credentialFailure('gateway', kind);
  const retryable = kind === 'rate_limited' || kind === 'unavailable';
  return new HttpException(
    retryable
      ? { code: 'gateway_unavailable', message: 'The AI gateway is temporarily unavailable; retry later', retryable }
      : {
          code: 'credential_provisioning_failed',
          message: 'The credential could not be stored with the AI gateway',
          retryable,
        },
    retryable ? HttpStatus.SERVICE_UNAVAILABLE : HttpStatus.BAD_GATEWAY,
    { cause },
  );
}
