import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type AICredentialRef,
  AiError,
  type AIModel,
  type ModelCapability,
  type ModelParameter,
  type ReasoningEffort,
  type AIOutput,
  type AIRequest,
  aiRequestSchema,
  type AIResponse,
  type AIUsage,
  type CapabilityDefinition,
  inputModalities,
  textChars,
  type GatewayRoute,
  matchesOutputSchema,
  outputValidator,
  type ProviderAttemptSummary,
  type RedactionSummary,
  renderMessages,
  type ResponseFormat,
  type TextEmbedInput,
  type TextGenerateInput,
  toAiError,
  UNAVAILABLE_USAGE,
} from '../../ai/contracts/index.js';
import type { GatewayInput, GatewayInvocation, GatewayResult, GatewayStreamChunk } from '../../gateway/index.js';
import { platformMetrics, setSpanAttributes, withSpan } from '../../observability/telemetry/telemetry.js';
import { promptSnapshotKey, type ScopeSnapshot, type SnapshotCredential } from '../contracts/policy-snapshot.js';
import { type StreamEvent, type StreamStartEvent, STREAM_EVENT_VERSION } from '../contracts/stream-events.js';
import {
  billingPeriod,
  canonicalJson,
  quotaWindowBounds,
  type UsageAttemptRecord,
  USAGE_RECORD_VERSION,
  type UsageRecord,
} from '../contracts/usage-record.js';
import { AccessDeniedError, type DataPlaneContext } from './access.js';
import { type CapabilityRegistry } from './capability-registry.js';
import { type GatewayClient, type UsageLedger, SnapshotUnavailableError, UsageBackpressureError } from './ports.js';
import { DEFAULT_REDACTOR_OPTIONS } from './redaction/defaults.js';
import {
  decide,
  DEFAULT_INFERENCE_OPTIONS,
  DEFAULT_LEASE_GRACE_MS,
  DEFAULT_LEASE_TTL_MS,
  type InferenceOptions,
} from './retry-policy.js';
import { type PlaceholderMap, type RestoreStats, StreamRestorer } from './redaction/placeholder-map.js';
import { type RedactionSettings, Redactor } from './redaction/redactor.js';
import { resolveRedaction } from './redaction/settings.js';
import { StageTimer } from './stage-timer.js';

// The live path (ADR 0023): validate the request, apply the compiled scope snapshot (capability
// scope, prompt, model, credential, quotas, payer), call the gateway with bounded retries and
// policy-approved fallbacks, and enqueue one usage record. No database reads or writes happen
// here except through the ports: snapshot lookups are done by the caller, usage is enqueued, and
// admission (a concurrency lease, an idempotency claim) is the only synchronous write, made only
// when the scope has a concurrency limit or the request sends an idempotency key.
//
// Every failure is an AiError, SnapshotUnavailableError or UsageBackpressureError; nothing before
// the gateway call reaches a provider.

interface RenderedPrompt {
  readonly name: string;
  readonly version: number;
  readonly messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[];
  readonly outputSchema: Readonly<Record<string, unknown>> | null;
}

interface Prepared {
  readonly request: AIRequest;
  readonly capability: CapabilityDefinition;
  readonly prompt: RenderedPrompt | undefined;
  readonly responseFormat: ResponseFormat | undefined;
  readonly gatewayInput: GatewayInput;
  readonly timeoutMs: number;
  readonly requestHash: string;
  // PII redaction to apply before routing (ADR 0029); undefined = none.
  readonly redaction: RedactionSettings | undefined;
}

// What redaction did for this request. The map is request-scoped memory only (ADR 0029).
interface AppliedRedaction {
  readonly settings: RedactionSettings;
  readonly engine: 'full' | 'rules';
  readonly map: PlaceholderMap;
  restoreStats?: RestoreStats;
}

interface Execution {
  readonly ctx: DataPlaneContext;
  readonly scope: ScopeSnapshot;
  // Replaced once by redaction (redacted input), before routing.
  prepared: Prepared;
  redaction: AppliedRedaction | undefined;
  readonly requestId: string;
  readonly startedAt: Date;
  readonly started: number;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly timer: StageTimer;
  readonly attempts: ProviderAttemptSummary[];
  readonly attemptRecords: UsageAttemptRecord[];
  route: GatewayRoute;
  rejectedCredential: AICredentialRef | null;
  released: boolean;
  // Set while the request holds a concurrency lease.
  lease: { renewal: NodeJS.Timeout | undefined } | undefined;
}

export interface StreamSession {
  readonly start: StreamStartEvent;
  // Deltas, then exactly one `done` or `error`. Calling return() (client gone) records the request
  // as cancelled.
  readonly events: AsyncGenerator<StreamEvent, void, undefined>;
}

// A request that is not a model call but is admitted, limited and recorded like one: web search and
// page fetching (ADR 0032).
export interface MeteredOperation {
  readonly capability: { readonly id: string; readonly version: number };
  readonly timeoutMs: number;
  // The validated request; hashed for the ledger, never stored.
  readonly request: unknown;
  // The vendor credential the operation uses; undefined when it needs none.
  readonly upstream?: { readonly provider: string; readonly credential: SnapshotCredential };
}

export interface MeteredRun {
  readonly requestId: string;
  readonly signal: AbortSignal;
  // Calls the vendor with the operation's credential: a live policy check before every attempt,
  // bounded retries, and one attempt row each. Only when `upstream` is set.
  attempt<T>(call: (credential: AICredentialRef, signal: AbortSignal) => Promise<T>): Promise<T>;
  // Adds to the ledger row's counts.
  count(unit: string, n: number): void;
}

export class InferenceEngine {
  // Requests in flight in this process, per product and per product/customer: added to recorded
  // requests for request quotas until their records are written. Concurrency limits use shared
  // leases instead (UsageLedger.admit).
  private readonly inflight = new Map<string, number>();

  constructor(
    readonly capabilities: CapabilityRegistry,
    private readonly gateway: GatewayClient,
    private readonly ledger: UsageLedger,
    private readonly options: InferenceOptions = DEFAULT_INFERENCE_OPTIONS,
    // PII redaction (ADR 0029). Without a detector only rule-covered types can be redacted.
    private readonly redactor: Redactor = new Redactor(undefined, DEFAULT_REDACTOR_OPTIONS),
  ) {}

  async invoke(
    ctx: DataPlaneContext,
    scope: ScopeSnapshot,
    rawRequest: unknown,
    callerSignal?: AbortSignal,
    timer: StageTimer = new StageTimer(),
  ): Promise<AIResponse> {
    const prepared = prepare(this.capabilities, ctx, scope, rawRequest, 'invoke');
    const exec = await this.begin(ctx, scope, prepared, callerSignal, timer);
    return withSpan('ai.request', spanAttributes(exec), async (requestSpan) => {
      try {
        let fallbacks: GatewayRoute[] | undefined;
        let retriesOnRoute = 0;
        let rotationRetried = false;
        for (;;) {
          await this.authorizeDispatch(exec);
          const attemptNumber = exec.attempts.length + 1;
          const attemptStart = new Date();
          const t0 = performance.now();
          let result: GatewayResult | undefined;
          let failure: AiError | undefined;
          const route = exec.route;
          try {
            result = await exec.timer.time('gateway', () =>
              withSpan('ai.attempt', attemptSpanAttributes(exec, attemptNumber), async (attemptSpan) => {
                const r = this.restoreResult(
                  exec,
                  await this.gateway.invoke(invocation(exec, attemptNumber), exec.signal),
                );
                setSpanAttributes(attemptSpan, {
                  'ai.provider_request_id': r.providerRequestId,
                  'ai.usage_source': r.usage.source,
                  'ai.input_tokens': r.usage.inputTokens,
                  'ai.output_tokens': r.usage.outputTokens,
                });
                return r;
              }),
            );
            // Structured-output validation is its own step (ADR 0018), after the gateway call:
            // the attempt's usage is kept even when the output fails it.
            enforceOutputSchema(prepared.responseFormat, result.output);
          } catch (err: unknown) {
            failure = toAiError(err, exec.signal);
          }
          this.recordAttempt(exec, route, attemptNumber, attemptStart, t0, result, failure);

          if (failure === undefined && result !== undefined) {
            setSpanAttributes(requestSpan, {
              'ai.model': route.model.id,
              'ai.attempts': exec.attempts.length,
              'ai.outcome': 'success',
            });
            await this.finish(exec, result.usage, null);
            return {
              requestId: exec.requestId,
              correlationId: ctx.correlationId,
              capability: { id: prepared.capability.id, version: prepared.capability.version },
              model: { id: route.model.id, provider: route.model.provider },
              ...(prepared.prompt !== undefined && {
                prompt: { name: prepared.prompt.name, version: prepared.prompt.version },
              }),
              output: result.output,
              ...(result.finishReason !== undefined && { finishReason: result.finishReason }),
              truncated: result.finishReason === 'length',
              usage: result.usage,
              attempts: [...exec.attempts],
              ...(exec.redaction !== undefined && { redaction: redactionSummary(exec.redaction) }),
            };
          }

          fallbacks ??= this.fallbackRoutes(exec);
          const next = await this.next(exec, failure!, fallbacks, { retriesOnRoute, rotationRetried });
          if (next === 'retry') {
            if (failure!.code === 'invalid_credential') rotationRetried = true;
            else retriesOnRoute++;
          } else {
            retriesOnRoute = 0;
            rotationRetried = false;
          }
        }
      } catch (err: unknown) {
        const error = toAiError(err, exec.signal);
        setSpanAttributes(requestSpan, { 'ai.model': exec.route.model.id, 'ai.attempts': exec.attempts.length });
        await this.finish(exec, UNAVAILABLE_USAGE, error.code);
        if (err instanceof AccessDeniedError || err instanceof SnapshotUnavailableError) throw err;
        throw error;
      }
    });
  }

  // Resolves once the first chunk has arrived (retries and fallbacks happen before that), or
  // rejects like invoke() when no attempt produced one.
  async stream(
    ctx: DataPlaneContext,
    scope: ScopeSnapshot,
    rawRequest: unknown,
    callerSignal?: AbortSignal,
    timer: StageTimer = new StageTimer(),
  ): Promise<StreamSession> {
    const prepared = prepare(this.capabilities, ctx, scope, rawRequest, 'stream');
    const exec = await this.begin(ctx, scope, prepared, callerSignal, timer);
    let fallbacks: GatewayRoute[] | undefined;
    let retriesOnRoute = 0;
    let rotationRetried = false;
    try {
      for (;;) {
        await this.authorizeDispatch(exec);
        const attemptNumber = exec.attempts.length + 1;
        const attemptStart = new Date();
        const t0 = performance.now();
        const route = exec.route;
        let iterator: AsyncIterator<GatewayStreamChunk> | undefined;
        let first: GatewayStreamChunk | undefined;
        let failure: AiError | undefined;
        try {
          iterator = this.gateway.stream(invocation(exec, attemptNumber), exec.signal)[Symbol.asyncIterator]();
          const opened = iterator;
          const next = await exec.timer.time('gateway', () => opened.next());
          if (next.done === true) throw new AiError('provider_permanent', 'The provider returned an empty stream');
          first = next.value;
        } catch (err: unknown) {
          failure = toAiError(err, exec.signal);
          await iterator?.return?.().catch(() => undefined);
        }
        if (failure === undefined && iterator !== undefined && first !== undefined) {
          return this.session(exec, route, attemptNumber, attemptStart, t0, iterator, first);
        }
        this.recordAttempt(exec, route, attemptNumber, attemptStart, t0, undefined, failure);
        fallbacks ??= this.fallbackRoutes(exec);
        const next = await this.next(exec, failure!, fallbacks, { retriesOnRoute, rotationRetried });
        if (next === 'retry') {
          if (failure!.code === 'invalid_credential') rotationRetried = true;
          else retriesOnRoute++;
        } else {
          retriesOnRoute = 0;
          rotationRetried = false;
        }
      }
    } catch (err: unknown) {
      const error = toAiError(err, exec.signal);
      await this.finish(exec, UNAVAILABLE_USAGE, error.code);
      if (err instanceof AccessDeniedError || err instanceof SnapshotUnavailableError) throw err;
      throw error;
    }
  }

  // Runs a non-model operation under the same admission as a model call: usage backpressure, quotas,
  // concurrency lease, live organization and key checks, and exactly one ledger row. It counts as
  // one request toward request quotas and uses no tokens.
  async metered<T>(
    ctx: DataPlaneContext,
    scope: ScopeSnapshot,
    operation: MeteredOperation,
    run: (run: MeteredRun) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    await this.checkQuotas(ctx, scope);
    const requestId = randomUUID();
    const startedAt = new Date();
    const started = performance.now();
    const deadline = Date.now() + operation.timeoutMs;
    const requestHash = createHash('sha256').update(canonicalJson(operation.request)).digest('hex');
    let leased: boolean;
    try {
      leased = await this.admit(ctx, scope, { idempotencyKey: undefined, requestHash }, requestId, deadline);
    } catch (err: unknown) {
      this.release(ctx);
      throw err;
    }
    const renewal = leased ? this.renewal(requestId, deadline) : undefined;
    const timeout = AbortSignal.timeout(operation.timeoutMs);
    const signal = callerSignal === undefined ? timeout : AbortSignal.any([callerSignal, timeout]);
    const { upstream, capability } = operation;
    const credential = upstream === undefined ? undefined : credentialRef(upstream.credential);
    const attempts: UsageAttemptRecord[] = [];
    const counts: Record<string, number> = {};
    let rejected = false;
    let errorCode: string | null = null;

    const dispatch = async (firstAttempt: boolean) => {
      await this.checkDispatch(ctx, scope, credential?.mode, firstAttempt);
    };
    const attempt = async <R>(call: (c: AICredentialRef, s: AbortSignal) => Promise<R>): Promise<R> => {
      if (upstream === undefined || credential === undefined) throw new Error('The operation has no upstream');
      let retries = 0;
      let rotationRetried = false;
      for (;;) {
        if (attempts.length > 0) await dispatch(false);
        const attemptStart = new Date();
        const t0 = performance.now();
        let result: R | undefined;
        let failure: AiError | undefined;
        try {
          result = await call(credential, signal);
        } catch (err: unknown) {
          failure = toAiError(err, signal);
        }
        const durationMs = Math.round(performance.now() - t0);
        const service = `${upstream.provider}/${capability.id}`;
        attempts.push({
          attemptNumber: attempts.length + 1,
          modelId: service,
          provider: upstream.provider,
          credentialId: credential.credentialId,
          outcome: failure?.code ?? 'success',
          durationMs,
          usageSource: 'unavailable',
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          cachedInputTokens: null,
          providerRequestId: null,
          startedAt: attemptStart,
        });
        platformMetrics.aiAttempt(upstream.provider, service, failure?.code ?? 'success', durationMs, {});
        if (failure === undefined) return result as R;
        if (signal.aborted) throw failure;
        const rotatedRecently =
          credential.rotatedAt !== undefined &&
          Date.now() - credential.rotatedAt.getTime() < this.options.rotationGraceMs;
        const decision = decide(
          failure,
          {
            attemptsMade: attempts.length,
            retriesOnRoute: retries,
            hasFallback: false,
            remainingMs: deadline - Date.now(),
            rotationRetryAvailable: failure.code === 'invalid_credential' && rotatedRecently && !rotationRetried,
          },
          this.options,
        );
        if (decision.action !== 'retry') {
          rejected = failure.code === 'invalid_credential';
          throw failure;
        }
        if (failure.code === 'invalid_credential') rotationRetried = true;
        else retries++;
        platformMetrics.aiRetry(failure.code);
        if (decision.delayMs > 0) await sleep(decision.delayMs, undefined, { signal });
      }
    };

    try {
      return await withSpan(
        'ai.request',
        {
          'ai.request_id': requestId,
          'ai.correlation_id': ctx.correlationId,
          'ai.capability': capability.id,
          'ai.capability_version': capability.version,
          'ai.provider': upstream?.provider,
          'tenant.product_id': ctx.productTenantId,
          'tenant.customer_id': ctx.customerTenantId,
          'platform.environment': ctx.environment,
        },
        async (span) => {
          await dispatch(true);
          const result = await run({
            requestId,
            signal,
            attempt,
            count: (unit, n) => {
              counts[unit] = (counts[unit] ?? 0) + n;
            },
          });
          setSpanAttributes(span, { 'ai.attempts': attempts.length, 'ai.outcome': 'success' });
          return result;
        },
      );
    } catch (err: unknown) {
      const error = toAiError(err, signal);
      errorCode = error.code;
      if (err instanceof AccessDeniedError || err instanceof SnapshotUnavailableError) throw err;
      throw error;
    } finally {
      const latencyMs = Math.round(performance.now() - started);
      platformMetrics.aiRequest(capability.id, errorCode ?? 'success', latencyMs);
      this.ledger.record({
        recordVersion: USAGE_RECORD_VERSION,
        id: requestId,
        productTenantId: ctx.productTenantId,
        customerTenantId: ctx.customerTenantId,
        resourceType: ctx.resourceScope?.type ?? null,
        resourceId: ctx.resourceScope?.id ?? null,
        actorId: ctx.actorId,
        apiKeyId: ctx.apiKeyId,
        correlationId: ctx.correlationId,
        idempotencyKey: null,
        requestHash,
        capability: capability.id,
        capabilityVersion: capability.version,
        promptName: null,
        promptVersion: null,
        ...(Object.keys(counts).length > 0 && { unitCounts: counts }),
        environment: ctx.environment,
        billingPeriod: billingPeriod(startedAt),
        status: errorCode === null ? 'succeeded' : 'failed',
        errorCode,
        // No model ran; the vendor is the provider.
        modelId: null,
        provider: attempts.length > 0 ? upstream!.provider : null,
        credentialId: attempts.length > 0 ? credential!.credentialId : null,
        credentialMode: attempts.length > 0 ? credential!.mode : null,
        credentialOwnerCustomerId: attempts.length > 0 ? credential!.owner.customerTenantId : null,
        payer: attempts.length > 0 ? scope.payers[credential!.mode] : null,
        usageSource: 'unavailable',
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        latencyMs,
        startedAt,
        completedAt: new Date(),
        rejectedCredentialId: rejected ? credential!.credentialId : null,
        rejectedCredentialOwnerCustomerId: rejected ? credential!.owner.customerTenantId : null,
        attempts,
      });
      this.release(ctx);
      if (leased) {
        clearInterval(renewal);
        await this.ledger.releaseLease(requestId);
      }
    }
  }

  // ---- request lifecycle ------------------------------------------------------------------

  // Quotas, admission (concurrency lease, idempotency claim) and routing: everything between
  // validation and the first gateway call. finish() releases what this takes.
  private authorizeDispatch(exec: Execution): Promise<void> {
    return exec.timer.time('dispatch', () =>
      this.checkDispatch(exec.ctx, exec.scope, exec.route.credential.mode, exec.attempts.length === 0),
    );
  }

  // `mode` is undefined for an operation that uses no credential, which nobody has to fund.
  private async checkDispatch(
    ctx: DataPlaneContext,
    scope: ScopeSnapshot,
    mode: AICredentialRef['mode'] | undefined,
    firstAttempt: boolean,
  ): Promise<void> {
    if (scope.productTenantId !== ctx.productTenantId || scope.customerTenantId !== ctx.customerTenantId)
      throw new SnapshotUnavailableError();
    let decision;
    try {
      decision = await this.ledger.canDispatch(ctx.productTenantId, ctx.apiKeyId, {
        organization: scope.organization,
        platformFunded: mode !== undefined && scope.payers[mode] === 'platform',
        firstAttempt,
      });
    } catch {
      throw new SnapshotUnavailableError();
    }
    if (decision === 'stale') throw new SnapshotUnavailableError();
    if (decision === 'limit') {
      const now = Date.now();
      throw exceeded(
        'organization daily request quota',
        'requests',
        quotaWindowBounds('day', new Date(now))[1].getTime() - now,
      );
    }
    if (decision !== true) throw new AccessDeniedError('tenant_context_denied', 'product_inactive');
  }

  private async begin(
    ctx: DataPlaneContext,
    scope: ScopeSnapshot,
    prepared: Prepared,
    callerSignal: AbortSignal | undefined,
    timer: StageTimer,
  ): Promise<Execution> {
    await timer.time('quota', () => this.checkQuotas(ctx, scope));
    const requestId = randomUUID();
    const startedAt = new Date();
    // The overall deadline bounds everything after validation: attempts and backoff.
    const deadline = Date.now() + prepared.timeoutMs;
    let leased: boolean;
    try {
      leased = await timer.time('quota', () =>
        this.admit(
          ctx,
          scope,
          { idempotencyKey: prepared.request.idempotencyKey, requestHash: prepared.requestHash },
          requestId,
          deadline,
        ),
      );
    } catch (err: unknown) {
      this.release(ctx);
      throw err;
    }
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, AbortSignal.timeout(prepared.timeoutMs)])
      : AbortSignal.timeout(prepared.timeoutMs);
    const exec: Execution = {
      ctx,
      scope,
      prepared,
      redaction: undefined,
      requestId,
      startedAt,
      started: performance.now(),
      signal,
      deadline,
      timer,
      attempts: [],
      attemptRecords: [],
      // Set just below; read only once an attempt has been made.
      route: undefined as unknown as GatewayRoute,
      rejectedCredential: null,
      released: false,
      lease: leased ? { renewal: this.renewal(requestId, deadline) } : undefined,
    };
    try {
      // Redaction runs once, before routing: every attempt and fallback sends the same redacted
      // input, and routing sees the redacted input's modalities (OCR text instead of a scan).
      if (prepared.redaction !== undefined) {
        await timer.time('redaction', () => this.redact(exec, prepared.redaction!));
      }
      const routed = exec.prepared;
      // Routing failures (policy, missing credential) are accepted requests: they are recorded.
      exec.route = timer.timeSync('snapshot', () =>
        resolveRoute(
          scope,
          routed.capability,
          routed.request.model,
          structured(routed),
          requestedParameters(routed),
          requiredInputs(routed),
          requestedReasoning(routed),
          routed.request.dataClass === 'personal',
        ),
      );
    } catch (err: unknown) {
      const error = toAiError(err, exec.signal);
      await this.finish(exec, UNAVAILABLE_USAGE, error.code);
      if (err instanceof AccessDeniedError || err instanceof SnapshotUnavailableError) throw err;
      throw error;
    }
    return exec;
  }

  // Replaces the caller's content with placeholders (ADR 0029). Fails closed: any error leaves
  // the request unsent. Template variables are redacted, never the tenant's template text.
  private async redact(exec: Execution, settings: RedactionSettings): Promise<void> {
    const prepared = exec.prepared;
    const { capability, request } = prepared;
    try {
      if (prepared.prompt !== undefined) {
        const outcome = await this.redactor.redact(
          { kind: 'variables', values: request.prompt!.variables },
          settings,
          exec.signal,
        );
        const redactedRequest = { ...request, prompt: { ...request.prompt!, variables: { ...outcome.variables! } } };
        const prompt = renderPrompt(exec.scope, redactedRequest, capability);
        const gatewayInput = parseInput(capability, withPromptMessages(request.input, prompt));
        enforceInputSize(capability, gatewayInput);
        exec.prepared = { ...prepared, prompt, gatewayInput };
        exec.redaction = { settings, engine: outcome.engine, map: outcome.map };
      } else {
        const input = prepared.gatewayInput.input as TextGenerateInput;
        const outcome = await this.redactor.redact({ kind: 'chat', input }, settings, exec.signal);
        const gatewayInput = parseInput(capability, outcome.input!);
        enforceInputSize(capability, gatewayInput);
        exec.prepared = { ...prepared, gatewayInput };
        exec.redaction = { settings, engine: outcome.engine, map: outcome.map };
      }
      platformMetrics.redaction('applied', exec.redaction.engine, exec.redaction.map.counts());
    } catch (err: unknown) {
      platformMetrics.redaction(toAiError(err, exec.signal).code, 'none');
      throw err;
    }
  }

  // With restore, puts original values back where the model kept a placeholder exactly. Runs
  // before structured-output validation, so the schema checks what the caller receives.
  private restoreResult(exec: Execution, result: GatewayResult): GatewayResult {
    const redaction = exec.redaction;
    if (redaction === undefined || !redaction.settings.restore) return result;
    if (result.output.type === 'text') {
      const restored = redaction.map.restore(result.output.text);
      redaction.restoreStats = restored.stats;
      return { ...result, output: { type: 'text', text: restored.text } };
    }
    if (result.output.type === 'json') {
      const restored = redaction.map.restoreJson(result.output.value);
      redaction.restoreStats = restored.stats;
      return { ...result, output: { type: 'json', value: restored.value } };
    }
    return result;
  }

  // Request and token quotas: limits from the snapshot, consumption from the ledger's counters plus
  // this process's in-flight requests. The check and the local slot are taken without awaiting in
  // between, so concurrent requests in one process cannot both pass the last request.
  private async checkQuotas(ctx: DataPlaneContext, scope: ScopeSnapshot): Promise<void> {
    if (!this.ledger.canRecord()) throw new UsageBackpressureError();
    const now = new Date();
    const checks = await Promise.all(
      scope.quotas.map(async (quota) => {
        const customer = quota.level === 'customer' ? ctx.customerTenantId : null;
        const used = await this.ledger.consumption(ctx.productTenantId, customer, quota.window);
        return { quota, used, key: inflightKey(ctx.productTenantId, customer) };
      }),
    );
    for (const { quota, used, key } of checks) {
      const inflight = this.inflight.get(key) ?? 0;
      const resetMs = quotaWindowBounds(quota.window, now)[1].getTime() - now.getTime();
      const window = quota.window === 'day' ? 'daily' : 'monthly';
      if (quota.maxRequests !== null && used.requests + inflight >= quota.maxRequests) {
        throw exceeded(`${quota.level} ${window} request quota`, 'requests', resetMs);
      }
      if (quota.maxTokens !== null && used.tokens >= quota.maxTokens) {
        throw exceeded(`${quota.level} ${window} token quota`, 'tokens', resetMs);
      }
    }
    for (const key of inflightKeys(ctx)) this.inflight.set(key, (this.inflight.get(key) ?? 0) + 1);
  }

  private release(ctx: DataPlaneContext): void {
    for (const key of inflightKeys(ctx)) {
      const n = (this.inflight.get(key) ?? 1) - 1;
      if (n <= 0) this.inflight.delete(key);
      else this.inflight.set(key, n);
    }
  }

  // Concurrency limits are one shared count per scope (leases in the database, across every
  // data-plane process). An idempotency key already used in this exact scope is never executed
  // again: no second provider call and no second usage record. Returns whether a lease was taken.
  private async admit(
    ctx: DataPlaneContext,
    scope: ScopeSnapshot,
    request: { readonly idempotencyKey: string | undefined; readonly requestHash: string },
    requestId: string,
    deadline: number,
  ): Promise<boolean> {
    const key = request.idempotencyKey;
    const result = await this.ledger.admit({
      requestId,
      productTenantId: ctx.productTenantId,
      customerTenantId: ctx.customerTenantId,
      concurrency: concurrencyLimits(scope, ctx.customerTenantId),
      leaseTtlMs: this.leaseTtl(deadline),
      idempotency:
        key === undefined
          ? null
          : { resourceScope: ctx.resourceScope, idempotencyKey: key, requestHash: request.requestHash },
    });
    if (result.admitted) return result.leased;
    if (result.reason === 'concurrency') throw exceeded(`${result.level} concurrency limit`, 'concurrency', 1000);
    if (!result.sameRequest) {
      throw new AiError('duplicate_request', 'This idempotency key was already used for a different request');
    }
    throw new AiError(
      'duplicate_request',
      `Request ${result.requestId} with this idempotency key was already accepted; see GET /v1/usage/requests/${result.requestId}`,
    );
  }

  // A lease lives until the request's deadline plus a grace period, capped at leaseTtlMs so a
  // crashed process frees long requests' slots soon; requests that outlive the cap renew it.
  private leaseTtl(deadline: number): number {
    const { ttlMs, graceMs } = this.leaseOptions();
    return Math.max(0, Math.min(deadline - Date.now(), ttlMs)) + graceMs;
  }

  private renewal(requestId: string, deadline: number): NodeJS.Timeout | undefined {
    const { ttlMs } = this.leaseOptions();
    if (deadline - Date.now() <= ttlMs) return undefined;
    const timer = setInterval(
      () => {
        void this.ledger.renewLease(requestId, this.leaseTtl(deadline));
      },
      Math.max(1, Math.floor(ttlMs / 2)),
    );
    timer.unref();
    return timer;
  }

  private leaseOptions(): { ttlMs: number; graceMs: number } {
    return {
      ttlMs: this.options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
      graceMs: this.options.leaseGraceMs ?? DEFAULT_LEASE_GRACE_MS,
    };
  }

  // After a failed attempt: retry the route, move to a fallback, or throw the error.
  private async next(
    exec: Execution,
    error: AiError,
    fallbacks: readonly GatewayRoute[],
    state: { retriesOnRoute: number; rotationRetried: boolean },
  ): Promise<'retry' | 'fallback'> {
    if (exec.signal.aborted) throw error;
    const route = exec.route;
    const tried = new Set(exec.attempts.map((a) => a.modelId));
    const fallback = fallbacks.find((f) => !tried.has(f.model.id));
    const rotatedRecently =
      route.credential.rotatedAt !== undefined &&
      Date.now() - route.credential.rotatedAt.getTime() < this.options.rotationGraceMs;
    const decision = decide(
      error,
      {
        attemptsMade: exec.attempts.length,
        retriesOnRoute: state.retriesOnRoute,
        hasFallback: fallback !== undefined,
        remainingMs: exec.deadline - Date.now(),
        rotationRetryAvailable: error.code === 'invalid_credential' && rotatedRecently && !state.rotationRetried,
      },
      this.options,
    );
    if (error.code === 'invalid_credential' && decision.action !== 'retry') {
      // The provider rejected the key; the control plane marks it invalid from the ledger.
      exec.rejectedCredential = route.credential;
    }
    if (decision.action === 'stop') throw error;
    if (decision.action === 'retry') {
      platformMetrics.aiRetry(error.code);
      if (decision.delayMs > 0) {
        const delay = decision.delayMs;
        await exec.timer.time('backoff', () => sleep(delay, undefined, { signal: exec.signal }));
      }
      return 'retry';
    }
    platformMetrics.aiFallback(error.code);
    exec.route = fallback!;
    return 'fallback';
  }

  // Policy-approved alternatives for default routing only; a requested model is never replaced.
  private fallbackRoutes(exec: Execution): GatewayRoute[] {
    if (exec.prepared.request.model !== undefined) return [];
    return fallbackRoutes(
      exec.scope,
      exec.prepared.capability,
      exec.route.model.id,
      structured(exec.prepared),
      requestedParameters(exec.prepared),
      requiredInputs(exec.prepared),
      requestedReasoning(exec.prepared),
      exec.prepared.request.dataClass === 'personal',
    );
  }

  private recordAttempt(
    exec: Execution,
    route: GatewayRoute,
    attemptNumber: number,
    attemptStart: Date,
    t0: number,
    result: { usage: AIUsage; providerRequestId?: string } | undefined,
    failure: AiError | undefined,
  ): void {
    const summary: ProviderAttemptSummary = {
      attemptNumber,
      modelId: route.model.id,
      outcome: failure?.code ?? 'success',
      durationMs: Math.round(performance.now() - t0),
      // Invalid structured output still consumed tokens: keep the reported usage.
      usage: result?.usage ?? UNAVAILABLE_USAGE,
      ...(result?.providerRequestId !== undefined && { providerRequestId: result.providerRequestId }),
    };
    exec.attempts.push(summary);
    exec.attemptRecords.push({
      attemptNumber,
      modelId: route.model.id,
      provider: route.model.provider,
      credentialId: route.credential.credentialId,
      outcome: summary.outcome,
      durationMs: summary.durationMs,
      usageSource: summary.usage.source,
      inputTokens: summary.usage.inputTokens ?? null,
      outputTokens: summary.usage.outputTokens ?? null,
      totalTokens: summary.usage.totalTokens ?? null,
      cachedInputTokens: summary.usage.cachedInputTokens ?? null,
      providerRequestId: summary.providerRequestId?.slice(0, 256) ?? null,
      startedAt: attemptStart,
    });
    platformMetrics.aiAttempt(route.model.provider, route.model.id, summary.outcome, summary.durationMs, {
      ...(summary.usage.inputTokens !== undefined && { input: summary.usage.inputTokens }),
      ...(summary.usage.outputTokens !== undefined && { output: summary.usage.outputTokens }),
    });
  }

  // Enqueues the usage record (off the request path) and releases the request's slots. The lease
  // is deleted before the response is returned, so a client's next request sees the slot free.
  private async finish(exec: Execution, usage: AIUsage, errorCode: string | null): Promise<void> {
    if (exec.released) return;
    exec.released = true;
    this.record(exec, usage, errorCode);
    this.release(exec.ctx);
    if (exec.lease !== undefined) {
      clearInterval(exec.lease.renewal);
      await exec.timer.time('quota', () => this.ledger.releaseLease(exec.requestId));
    }
  }

  private record(exec: Execution, usage: AIUsage, errorCode: string | null): void {
    const { ctx, prepared } = exec;
    const route = exec.attempts.length > 0 ? exec.route : undefined;
    const credential = route?.credential;
    const latencyMs = Math.round(performance.now() - exec.started);
    platformMetrics.aiRequest(prepared.capability.id, errorCode ?? 'success', latencyMs);
    const record: UsageRecord = {
      recordVersion: USAGE_RECORD_VERSION,
      id: exec.requestId,
      productTenantId: ctx.productTenantId,
      customerTenantId: ctx.customerTenantId,
      resourceType: ctx.resourceScope?.type ?? null,
      resourceId: ctx.resourceScope?.id ?? null,
      actorId: ctx.actorId,
      apiKeyId: ctx.apiKeyId,
      correlationId: ctx.correlationId,
      idempotencyKey: prepared.request.idempotencyKey ?? null,
      requestHash: prepared.requestHash,
      capability: prepared.capability.id,
      capabilityVersion: prepared.capability.version,
      promptName: prepared.request.prompt?.name ?? null,
      promptVersion: prepared.request.prompt?.version ?? null,
      personalData: prepared.request.dataClass === 'personal',
      ...(exec.redaction !== undefined && {
        redaction: { engine: exec.redaction.engine, entities: exec.redaction.map.counts() },
      }),
      environment: ctx.environment,
      billingPeriod: billingPeriod(exec.startedAt),
      status: errorCode === null ? 'succeeded' : 'failed',
      errorCode,
      modelId: route?.model.id ?? null,
      provider: route?.model.provider ?? null,
      credentialId: credential?.credentialId ?? null,
      credentialMode: credential?.mode ?? null,
      credentialOwnerCustomerId: credential?.owner.customerTenantId ?? null,
      payer: credential === undefined ? null : exec.scope.payers[credential.mode],
      usageSource: usage.source,
      inputTokens: usage.inputTokens ?? null,
      outputTokens: usage.outputTokens ?? null,
      totalTokens: usage.totalTokens ?? null,
      latencyMs,
      startedAt: exec.startedAt,
      completedAt: new Date(),
      rejectedCredentialId: exec.rejectedCredential?.credentialId ?? null,
      rejectedCredentialOwnerCustomerId: exec.rejectedCredential?.owner.customerTenantId ?? null,
      attempts: [...exec.attemptRecords],
    };
    exec.timer.timeSync('usage', () => this.ledger.record(record));
  }

  private session(
    exec: Execution,
    route: GatewayRoute,
    attemptNumber: number,
    attemptStart: Date,
    t0: number,
    iterator: AsyncIterator<GatewayStreamChunk>,
    first: GatewayStreamChunk,
  ): StreamSession {
    const { prepared } = exec;
    const start: StreamStartEvent = {
      type: 'start',
      v: STREAM_EVENT_VERSION,
      requestId: exec.requestId,
      correlationId: exec.ctx.correlationId,
      capability: { id: prepared.capability.id, version: prepared.capability.version },
      model: { id: route.model.id, provider: route.model.provider },
      ...(prepared.prompt !== undefined && {
        prompt: { name: prepared.prompt.name, version: prepared.prompt.version },
      }),
    };
    // Generators cannot be arrow functions; bind what the stream needs from the engine.
    const settle = (end: { usage: AIUsage; providerRequestId?: string } | undefined, failure: AiError | undefined) => {
      this.recordAttempt(exec, route, attemptNumber, attemptStart, t0, end, failure);
      return this.finish(exec, end?.usage ?? UNAVAILABLE_USAGE, failure?.code ?? null);
    };
    const restorer = exec.redaction?.settings.restore === true ? new StreamRestorer(exec.redaction.map) : undefined;
    let started = false;
    async function* events(): AsyncGenerator<StreamEvent, void, undefined> {
      started = true;
      let end: { usage: AIUsage; providerRequestId?: string } | undefined;
      let failure: AiError | undefined;
      try {
        let chunk = first;
        for (;;) {
          if (chunk.type === 'end') {
            // Text held back in case it was the start of a placeholder.
            const rest = restorer?.flush() ?? '';
            if (rest !== '') yield { type: 'delta', text: rest };
            end = {
              usage: chunk.usage,
              ...(chunk.providerRequestId !== undefined && { providerRequestId: chunk.providerRequestId }),
            };
            break;
          }
          const text = restorer === undefined ? chunk.text : restorer.push(chunk.text);
          if (text !== '') yield { type: 'delta', text };
          const next = await exec.timer.time('gateway', () => iterator.next());
          if (next.done === true) throw new AiError('provider_permanent', 'The provider stream ended early');
          chunk = next.value;
        }
      } catch (err: unknown) {
        failure = toAiError(err, exec.signal);
      } finally {
        if (end === undefined && failure === undefined) {
          // The consumer stopped early (client disconnected): cancel upstream and record it.
          failure = new AiError('cancelled', 'The client closed the stream');
        }
        if (end === undefined) await iterator.return?.().catch(() => undefined);
        await settle(end, failure);
      }
      // Not reached when the consumer stopped early: return() only runs the finally block.
      if (failure !== undefined) {
        yield {
          type: 'error',
          error: {
            code: `ai_${failure.code}`,
            message: failure.message,
            retryable: failure.retryable,
            correlationId: exec.ctx.correlationId,
          },
        };
        return;
      }
      if (exec.redaction !== undefined && restorer !== undefined) exec.redaction.restoreStats = restorer.stats();
      yield {
        type: 'done',
        usage: end!.usage,
        attempts: [...exec.attempts],
        ...(exec.redaction !== undefined && { redaction: redactionSummary(exec.redaction) }),
      };
    }
    // return() on a generator that never started skips its finally block: a client gone before
    // the first read must still cancel upstream, release the lease and record the request.
    const stream = events();
    const close = stream.return.bind(stream);
    stream.return = async (value) => {
      const result = await close(value);
      if (!started) {
        started = true;
        await iterator.return?.().catch(() => undefined);
        await settle(undefined, new AiError('cancelled', 'The client closed the stream'));
      }
      return result;
    };
    return { start, events: stream };
  }
}

// ---- request preparation ----------------------------------------------------------------

function prepare(
  registry: CapabilityRegistry,
  ctx: DataPlaneContext,
  scope: ScopeSnapshot,
  raw: unknown,
  mode: 'invoke' | 'stream',
): Prepared {
  const request = parseRequest(raw);
  const capability = registry.resolve(request.capability, request.capabilityVersion);
  if (!ctx.scopes.includes(capability.requiredScope)) {
    throw new AiError('policy_denied', 'API key lacks the scope for this capability');
  }
  const redaction = resolveRedaction(scope.redaction, request.redaction, capability);
  const prompt = request.prompt === undefined ? undefined : renderPrompt(scope, request, capability);
  const responseFormat = resolveResponseFormat(request, prompt);
  const gatewayInput = parseInput(capability, withPromptMessages(request.input, prompt));
  enforceInputSize(capability, gatewayInput);
  if (responseFormat?.type === 'json_schema' && !capability.supportsStructuredOutput) {
    throw new AiError('validation', 'This capability does not support structured output');
  }
  if (mode === 'stream') {
    if (capability.operation !== 'chat') throw new AiError('validation', 'Streaming supports chat capabilities only');
    if (responseFormat !== undefined) throw new AiError('validation', 'Streaming does not support structured output');
    if (inputModalities(gatewayInput.operation === 'chat' ? gatewayInput.input.messages : []).length > 0) {
      throw new AiError('validation', 'Streaming does not support image or document input');
    }
  }
  return {
    request,
    capability,
    prompt,
    responseFormat,
    gatewayInput,
    timeoutMs: Math.min(request.timeoutMs ?? capability.defaultTimeoutMs, capability.maxTimeoutMs),
    requestHash: createHash('sha256').update(canonicalJson(raw)).digest('hex'),
    redaction,
  };
}

function renderPrompt(scope: ScopeSnapshot, request: AIRequest, capability: CapabilityDefinition): RenderedPrompt {
  if (capability.operation !== 'chat') {
    throw new AiError('validation', 'Prompt templates apply to chat capabilities only');
  }
  const reference = request.prompt!;
  const found = scope.prompts[promptSnapshotKey(reference.name, reference.version)];
  if (found === undefined) throw new AiError('validation', 'Unknown prompt name or version');
  if (found.status !== 'active') throw new AiError('validation', 'The prompt version is not active');
  if (found.capability !== capability.id) {
    throw new AiError('validation', 'The prompt version was written for a different capability');
  }
  return {
    name: reference.name,
    version: reference.version,
    messages: renderMessages(found.messages, found.variables, reference.variables),
    outputSchema: found.outputSchema,
  };
}

function resolveResponseFormat(request: AIRequest, prompt: RenderedPrompt | undefined): ResponseFormat | undefined {
  if (prompt?.outputSchema == null) return request.responseFormat;
  if (request.responseFormat !== undefined) {
    throw new AiError('validation', 'responseFormat cannot be combined with a prompt that defines an output schema');
  }
  return {
    type: 'json_schema',
    name: prompt.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64),
    schema: { ...prompt.outputSchema },
  };
}

function withPromptMessages(input: unknown, prompt: RenderedPrompt | undefined): unknown {
  if (prompt === undefined) return input;
  if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) {
    throw new AiError('validation', 'input must be an object when a prompt is used');
  }
  if (input !== undefined && 'messages' in input) {
    throw new AiError('validation', 'input.messages cannot be combined with a prompt');
  }
  return { ...(input ?? {}), messages: prompt.messages.map((m) => ({ ...m })) };
}

// Guardrail: bounds total text after prompt rendering, before any provider call.
function enforceInputSize(capability: CapabilityDefinition, input: GatewayInput): void {
  const chars =
    input.operation === 'chat' ? textChars(input.input.messages) : input.input.texts.reduce((n, t) => n + t.length, 0);
  if (chars > capability.maxInputChars) {
    throw new AiError('validation', `Input exceeds ${capability.maxInputChars} characters for ${capability.id}`);
  }
}

// Structured output is untrusted: it must be JSON and satisfy the schema, or the request fails
// closed with output_invalid. The output itself is never logged or echoed in the error.
function enforceOutputSchema(responseFormat: ResponseFormat | undefined, output: AIOutput): void {
  if (responseFormat?.type !== 'json_schema') return;
  if (output.type !== 'json' || !matchesOutputSchema(responseFormat.schema, output.value)) {
    throw new AiError('output_invalid', 'The model output did not match the required schema');
  }
}

function parseRequest(raw: unknown): AIRequest {
  const parsed = aiRequestSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))].join(', ');
    throw new AiError('validation', `Invalid AI request (${fields})`);
  }
  if (parsed.data.responseFormat?.type === 'json_schema') {
    try {
      outputValidator(parsed.data.responseFormat.schema);
    } catch {
      throw new AiError('validation', 'responseFormat.schema is not a valid JSON Schema');
    }
  }
  return parsed.data;
}

function parseInput(capability: CapabilityDefinition, input: unknown): GatewayInput {
  const parsed = capability.inputSchema.safeParse(input);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => ['input', ...i.path].join('.')))].join(', ');
    throw new AiError('validation', `Invalid input for ${capability.id}@${capability.version} (${fields})`);
  }
  return capability.operation === 'chat'
    ? { operation: 'chat', input: parsed.data as TextGenerateInput }
    : { operation: 'embedding', input: parsed.data as TextEmbedInput };
}

// Optional parameters the caller set; checked against the model's unsupportedParameters.
// Image/document parts in a chat request; the model must have the matching input capability.
function requiredInputs(prepared: Prepared): ModelCapability[] {
  const request = prepared.gatewayInput;
  return request.operation === 'chat' ? inputModalities(request.input.messages) : [];
}

function requestedReasoning(prepared: Prepared): ReasoningEffort | undefined {
  const request = prepared.gatewayInput;
  return request.operation === 'chat' ? request.input.reasoning?.effort : undefined;
}

function requestedParameters(prepared: Prepared): ModelParameter[] {
  const request = prepared.gatewayInput;
  return request.operation === 'chat' && request.input.temperature !== undefined ? ['temperature'] : [];
}

function structured(prepared: Prepared): boolean {
  return prepared.responseFormat?.type === 'json_schema';
}

// ---- routing from the snapshot ----------------------------------------------------------

// Same rules as the control plane's model policy (docs/model-policy.md), applied to the
// compiled allowlist, defaults, fallbacks and per-provider credential.
export function resolveRoute(
  scope: ScopeSnapshot,
  capability: CapabilityDefinition,
  requestedModel: string | undefined,
  structuredOutput: boolean,
  parameters: readonly ModelParameter[] = [],
  inputs: readonly ModelCapability[] = [],
  reasoning: ReasoningEffort | undefined = undefined,
  personalData = false,
): GatewayRoute {
  if (personalData && !scope.personalDataMode) {
    throw new AiError('policy_denied', 'Requests containing personal data are not enabled for this product');
  }
  const needed = capability.requiredModelCapability;
  let modelId: string;
  if (requestedModel !== undefined) {
    const model = scope.catalog.find((m) => m.id === requestedModel);
    if (model === undefined || model.status === 'disabled') {
      throw new AiError('validation', 'The requested model is not available on this platform');
    }
    if (!model.capabilities.includes(needed)) {
      throw new AiError('validation', 'The requested model does not support this capability');
    }
    modelId = model.id;
  } else {
    const fallbackDefault = needed === 'chat' || needed === 'embeddings' ? scope.defaults[needed] : undefined;
    if (fallbackDefault === undefined) {
      throw new AiError('validation', 'No default model is configured for this capability; request a model');
    }
    modelId = fallbackDefault;
  }

  const model = allowedModel(scope, modelId);
  if (model === undefined) {
    throw new AiError(
      'policy_denied',
      requestedModel !== undefined
        ? 'The requested model is not allowed by the model policy'
        : 'The default model for this capability is not allowed by the model policy',
    );
  }
  if (!model.capabilities.includes(needed)) {
    throw new AiError('validation', 'The default model does not support this capability');
  }
  if (structuredOutput && !model.capabilities.includes('structured_output')) {
    throw new AiError('validation', 'The selected model does not support structured output');
  }
  const missingInput = inputs.find((i) => !model.capabilities.includes(i));
  if (missingInput !== undefined) {
    throw new AiError(
      'validation',
      `The selected model does not support ${missingInput === 'image_input' ? 'image' : 'document'} input`,
    );
  }
  if (reasoning !== undefined && model.reasoningEfforts?.includes(reasoning) !== true) {
    throw new AiError(
      'validation',
      `The selected model does not support the reasoning effort "${reasoning}"; remove it`,
    );
  }
  const rejected = parameters.find((p) => model.unsupportedParameters?.includes(p) === true);
  if (rejected !== undefined) {
    throw new AiError('validation', `The selected model does not support the ${rejected} parameter; remove it`);
  }
  const credential = scope.credentials[model.provider];
  if (credential === undefined) {
    throw new AiError('credential_unavailable', 'No active provider credential is configured for the selected model');
  }
  if (personalData) {
    if (model.zeroRetentionExcluded !== undefined) {
      throw new AiError('policy_denied', 'The selected model cannot be used with zero data retention');
    }
    if (!credential.zeroRetentionAttested) {
      throw new AiError(
        'policy_denied',
        'The provider credential has no zero data retention attestation; confirm it on the credential first',
      );
    }
  }
  return { model, credential: credentialRef(credential) };
}

export function fallbackRoutes(
  scope: ScopeSnapshot,
  capability: CapabilityDefinition,
  primaryModelId: string,
  structuredOutput: boolean,
  parameters: readonly ModelParameter[] = [],
  inputs: readonly ModelCapability[] = [],
  reasoning: ReasoningEffort | undefined = undefined,
  personalData = false,
): GatewayRoute[] {
  const needed = capability.requiredModelCapability;
  if (needed !== 'chat' && needed !== 'embeddings') return [];
  const routes: GatewayRoute[] = [];
  for (const id of scope.fallbacks[needed] ?? []) {
    if (id === primaryModelId) continue;
    const model = allowedModel(scope, id);
    if (model === undefined || !model.capabilities.includes(needed)) continue;
    if (structuredOutput && !model.capabilities.includes('structured_output')) continue;
    if (parameters.some((p) => model.unsupportedParameters?.includes(p) === true)) continue;
    if (inputs.some((i) => !model.capabilities.includes(i))) continue;
    if (personalData && model.zeroRetentionExcluded !== undefined) continue;
    if (reasoning !== undefined && model.reasoningEfforts?.includes(reasoning) !== true) continue;
    const credential = scope.credentials[model.provider];
    if (personalData && credential?.zeroRetentionAttested !== true) continue;
    if (credential !== undefined) routes.push({ model, credential: credentialRef(credential) });
  }
  return routes;
}

function allowedModel(scope: ScopeSnapshot, id: string): AIModel | undefined {
  if (!scope.allowedModelIds.includes(id)) return undefined;
  return scope.catalog.find((m) => m.id === id) as AIModel | undefined;
}

function credentialRef(credential: SnapshotCredential): AICredentialRef {
  return {
    credentialId: credential.credentialId,
    mode: credential.mode,
    owner: { ...credential.owner, resourceScope: null },
    gatewayReference: credential.gatewayReference,
    ...(credential.rotatedAt !== null && { rotatedAt: new Date(credential.rotatedAt) }),
  };
}

// ---- helpers ----------------------------------------------------------------------------

function invocation(exec: Execution, attemptNumber: number): GatewayInvocation {
  const { ctx, prepared } = exec;
  return {
    route: exec.route,
    request: prepared.gatewayInput,
    responseFormat: prepared.responseFormat,
    attemptNumber,
    metadata: {
      requestId: exec.requestId,
      correlationId: ctx.correlationId,
      productTenantId: ctx.productTenantId,
      customerTenantId: ctx.customerTenantId,
      capability: `${prepared.capability.id}@${prepared.capability.version}`,
      environment: ctx.environment,
    },
  };
}

function spanAttributes(exec: Execution) {
  return {
    'ai.request_id': exec.requestId,
    'ai.correlation_id': exec.ctx.correlationId,
    'ai.capability': exec.prepared.capability.id,
    'ai.capability_version': exec.prepared.capability.version,
    'ai.prompt_name': exec.prepared.prompt?.name,
    'ai.prompt_version': exec.prepared.prompt?.version,
    'tenant.product_id': exec.ctx.productTenantId,
    'tenant.customer_id': exec.ctx.customerTenantId,
    'platform.environment': exec.ctx.environment,
  };
}

function attemptSpanAttributes(exec: Execution, attemptNumber: number) {
  return {
    'ai.request_id': exec.requestId,
    'ai.attempt': attemptNumber,
    'ai.model': exec.route.model.id,
    'ai.provider': exec.route.model.provider,
  };
}

function redactionSummary(redaction: AppliedRedaction): RedactionSummary {
  const restore = redaction.settings.restore;
  return {
    applied: true,
    engine: redaction.engine,
    language: redaction.settings.language,
    documentMode: redaction.settings.documentMode,
    entities: redaction.map.counts(),
    ...(restore && { restored: redaction.restoreStats?.restored ?? 0 }),
    ...(restore && { unresolved: redaction.restoreStats?.unresolved ?? 0 }),
  };
}

function inflightKey(productTenantId: string, customerTenantId: string | null): string {
  return customerTenantId === null ? productTenantId : `${productTenantId}/${customerTenantId}`;
}

function inflightKeys(ctx: DataPlaneContext): string[] {
  return ctx.customerTenantId === null
    ? [ctx.productTenantId]
    : [ctx.productTenantId, inflightKey(ctx.productTenantId, ctx.customerTenantId)];
}

// The scope's concurrency limit per level: the lowest maxConcurrent of its quotas (any window).
function concurrencyLimits(
  scope: ScopeSnapshot,
  customerTenantId: string | null,
): { product: number | null; customer: number | null } {
  const lowest = (level: 'product' | 'customer') =>
    scope.quotas
      .filter((q) => q.level === level && q.maxConcurrent !== null)
      .reduce<number | null>((min, q) => (min === null ? q.maxConcurrent : Math.min(min, q.maxConcurrent!)), null);
  return { product: lowest('product'), customer: customerTenantId === null ? null : lowest('customer') };
}

function exceeded(what: string, kind: 'requests' | 'tokens' | 'concurrency', retryAfterMs: number): AiError {
  platformMetrics.quotaRejection(kind);
  return new AiError('quota_exceeded', `The ${what} has been reached`, {
    retryAfterMs: Math.max(0, Math.min(retryAfterMs, 31 * 86_400_000)),
  });
}
