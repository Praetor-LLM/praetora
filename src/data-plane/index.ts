// Public surface of the data plane (ADR 0023). The control plane may import from here; the data
// plane never imports the control plane.
export * from './contracts/policy-snapshot.js';
export * from './contracts/stream-events.js';
export * from './contracts/usage-record.js';
export { AccessDeniedError, type DataPlaneContext } from './core/access.js';
export { BUILT_IN_CAPABILITIES, CapabilityRegistry } from './core/capability-registry.js';
export {
  fallbackRoutes,
  InferenceEngine,
  type MeteredOperation,
  type MeteredRun,
  resolveRoute,
  type StreamSession,
} from './core/inference-engine.js';
export {
  type Consumption,
  type GatewayClient,
  type PiiDetector,
  PiiDetectorError,
  type PolicySnapshotReader,
  SnapshotUnavailableError,
  UsageBackpressureError,
  type UsageLedger,
} from './core/ports.js';
export {
  type AttemptDecision,
  backoffDelayMs,
  decide,
  DEFAULT_INFERENCE_OPTIONS,
  type InferenceOptions,
} from './core/retry-policy.js';
export { StageTimer } from './core/stage-timer.js';
export { PostgresSnapshotReader } from './adapters/postgres-snapshot-reader.js';
export { countLiveLeases, PostgresUsageLedger } from './adapters/postgres-usage-ledger.js';
export {
  aiAttempts,
  aiIdempotencyKeys,
  aiInflightLeases,
  aiRequests,
  attemptTotalTokens,
  policySnapshotDirty,
  policySnapshots,
  usageCounters,
} from './data-plane.schema.js';
export { DataPlaneModule } from './data-plane.module.js';
export { GATEWAY_CLIENT, INFERENCE_OPTIONS, PII_DETECTOR, SNAPSHOT_READER, USAGE_LEDGER } from './data-plane.tokens.js';
export { AI_ERROR_HTTP_STATUS, type AiErrorPayload, AiHttpException } from './http/ai-http.js';
export { DATA_PLANE_ERRORS, toHttpError } from './http/data-plane-errors.js';
export { sendEventStream } from './http/event-stream.js';
