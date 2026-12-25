import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Secret } from './secret.js';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

// Raw environment variables. Every variable the service reads must be declared here.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PLATFORM_ENVIRONMENT: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/, 'must be 1-32 lowercase letters, digits or hyphens')
    .optional(),
  HOST: z.string().min(1, 'must not be empty').default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  HTTP_BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/, 'must be a size such as 512kb or 1mb')
    .default('1mb'),
  READINESS_CHECK_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2000),
  // Runtime role with data (DML) privileges only. Migrations use MIGRATION_DATABASE_URL.
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\/\S+$/, 'must be a postgres:// or postgresql:// connection URL')
    .optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(300_000).default(10_000),
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(365),
  // Resilient inference: bounded attempts and backoff per logical request.
  AI_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(6).default(3),
  AI_MAX_RETRIES_PER_ROUTE: z.coerce.number().int().min(0).max(3).default(1),
  AI_RETRY_BASE_DELAY_MS: z.coerce.number().int().min(0).max(10_000).default(250),
  AI_RETRY_MAX_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(4_000),
  AI_ROTATION_GRACE_MS: z.coerce.number().int().min(0).max(600_000).default(120_000),
  // Data plane (ADR 0023): policy snapshot cache and the batched usage writer.
  DATA_PLANE_SNAPSHOT_TTL_MS: z.coerce.number().int().min(0).max(300_000).default(30_000),
  // How long a request waits for a snapshot that is being recompiled before failing with 503.
  DATA_PLANE_SNAPSHOT_WAIT_MS: z.coerce.number().int().min(0).max(30_000).default(2_000),
  DATA_PLANE_USAGE_FLUSH_MS: z.coerce.number().int().min(10).max(10_000).default(200),
  DATA_PLANE_USAGE_BATCH: z.coerce.number().int().min(1).max(1_000).default(100),
  // Queued usage records past which new requests are refused (503) until the writer catches up.
  DATA_PLANE_USAGE_QUEUE_LIMIT: z.coerce.number().int().min(1).max(1_000_000).default(10_000),
  // Quota consumption read from usage_counters is reused for this long (plus local unflushed usage).
  DATA_PLANE_COUNTER_CACHE_MS: z.coerce.number().int().min(0).max(60_000).default(1_000),
  // Concurrency leases: lifetime cap (longer requests renew every half of it) and the grace past a
  // request's deadline. Together they bound how long a crashed process holds concurrency slots.
  DATA_PLANE_LEASE_TTL_MS: z.coerce.number().int().min(1_000).max(600_000).default(60_000),
  DATA_PLANE_LEASE_GRACE_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),
  // Control plane: fallback poll for products marked dirty (LISTEN/NOTIFY is the fast path).
  SNAPSHOT_COMPILE_POLL_MS: z.coerce.number().int().min(100).max(300_000).default(5_000),
  // OpenTelemetry. Export is enabled only when the endpoint is set.
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  // Exporter auth headers ("key=value,..."); a secret.
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  OTEL_SERVICE_NAME: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .default('praetor-llm'),
  OTEL_METRIC_EXPORT_INTERVAL_MS: z.coerce.number().int().min(1_000).max(300_000).default(60_000),
  // Retrieval: maximum inline document content (decoded bytes). Keep HTTP_BODY_LIMIT
  // large enough for base64 files (about 1.4x).
  RETRIEVAL_MAX_CONTENT_BYTES: z.coerce
    .number()
    .int()
    .min(1_024)
    .max(50 * 1024 * 1024)
    .default(700_000),
  // Web fetching (ADR 0032): pages per request, bytes per page (also after decompression) and time
  // per page.
  WEB_FETCH_MAX_PAGES: z.coerce.number().int().min(1).max(20).default(5),
  WEB_FETCH_MAX_PAGE_BYTES: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(20 * 1024 * 1024)
    .default(5 * 1024 * 1024),
  WEB_FETCH_PAGE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(15_000),
  // Page about the crawler, added to its User-Agent so site owners can reach the operator.
  WEB_FETCH_CONTACT_URL: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(200)]).optional(),
  // Durable jobs (ADR 0014).
  JOBS_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
  JOBS_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(1_000),
  JOBS_MAX_PAYLOAD_BYTES: z.coerce
    .number()
    .int()
    .min(1_024)
    .max(50 * 1024 * 1024)
    .default(10 * 1024 * 1024),
  // Per-product backlog caps for queued jobs (queued payloads hold customer content). Enqueue past
  // either cap is rejected with 429; the check is advisory under concurrent enqueues.
  JOBS_MAX_QUEUED_PER_PRODUCT: z.coerce.number().int().min(1).max(1_000_000).default(1_000),
  JOBS_MAX_QUEUED_BYTES_PER_PRODUCT: z.coerce
    .number()
    .int()
    .min(1_024)
    .max(10 * 1024 * 1024 * 1024)
    .default(256 * 1024 * 1024),
  // Run the worker inside the API process (single-service deployments). Default: separate worker.
  JOBS_RUN_IN_API: z.enum(['true', 'false']).default('false'),
  // Platform administrators (ADR 0020). 32 random bytes, base64: encrypts TOTP secrets at rest.
  // Required in production; elsewhere an insecure, well-known development key is used.
  ADMIN_ENCRYPTION_KEY: z.string().optional(),
  ADMIN_SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(480).default(30),
  ADMIN_SESSION_MAX_HOURS: z.coerce.number().int().min(1).max(72).default(12),
  // Sensitive admin actions need a TOTP re-check this recent.
  ADMIN_STEP_UP_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
  // Secure, __Host- prefixed session cookie. Must be true in production.
  ADMIN_COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  // Sign-in throttling: attempts per client IP per window, and consecutive failures per account
  // before a lockout (which doubles on each further run of failures, up to 24 hours).
  ADMIN_LOGIN_MAX_PER_IP: z.coerce.number().int().min(3).max(1_000).default(20),
  ADMIN_LOGIN_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1_440).default(15),
  ADMIN_LOCKOUT_THRESHOLD: z.coerce.number().int().min(3).max(20).default(5),
  ADMIN_LOCKOUT_MINUTES: z.coerce.number().int().min(1).max(1_440).default(15),
  ADMIN_MFA_ISSUER: z
    .string()
    .regex(/^[A-Za-z0-9 ._-]{1,40}$/, 'must be 1-40 letters, digits, spaces, ".", "_" or "-"')
    .default('Praetor LLM'),
  // Reverse proxies in front of the API (Express "trust proxy" hops). Client IPs for sign-in
  // throttling come from X-Forwarded-For only through this many trusted hops.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  // Portkey stores request/response content unless told not to (x-portkey-debug: false).
  PORTKEY_STORE_CONTENT: z.enum(['true', 'false']).default('false'),
  // Gateway adapter behind GATEWAY_ADAPTER (ADR 0004). `fake` makes no network calls and is
  // refused in production.
  AI_GATEWAY: z.enum(['portkey', 'litellm', 'fake']).optional(),
  // Portkey (ADR 0005). Managed Portkey; one workspace per platform environment.
  PORTKEY_BASE_URL: z.url({ protocol: /^https?$/ }).default('https://api.portkey.ai/v1'),
  // Workspace service key limited to completion APIs (inference only).
  PORTKEY_INFERENCE_API_KEY: z.string().optional(),
  // Workspace service key with workspace_integrations.* and providers.* scopes (BYOK lifecycle).
  PORTKEY_PROVISIONING_API_KEY: z.string().optional(),
  // The environment's Portkey workspace (one per platform environment, ADR 0005 §2). Empty means
  // unset (as in .env.example); it is required only when AI_GATEWAY=portkey (checked below).
  PORTKEY_WORKSPACE_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{0,128}$/, 'must be a Portkey workspace ID or slug')
    .optional(),
  // Upper bound for a single gateway call; AiService deadlines are usually shorter.
  PORTKEY_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(300_000),
  // Self-hosted LiteLLM proxy (ADR 0024), e.g. https://gateway.example.org. Empty means
  // unset (as in .env.example); it is required only when AI_GATEWAY=litellm (checked below).
  LITELLM_BASE_URL: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).optional(),
  // LiteLLM virtual key limited to the LLM API routes (inference only).
  LITELLM_INFERENCE_API_KEY: z.string().optional(),
  // LiteLLM key with proxy-admin rights, used only for the BYOK lifecycle (credentials, models).
  LITELLM_PROVISIONING_API_KEY: z.string().optional(),
  // Upper bound for a single gateway call; AiService deadlines are usually shorter.
  LITELLM_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(300_000),
  // PII redactor sidecar (ADR 0029, docker/redactor), e.g. http://praetor-redactor:8080 on the
  // private network. Empty: no detector; only rule-covered types can be redacted.
  REDACTOR_URL: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).optional(),
  // Shared bearer token the sidecar checks (its REDACTOR_TOKEN). A platform secret.
  REDACTOR_TOKEN: z.string().optional(),
  // Upper bound per detector call; OCR of a multi-page scan is the slow case.
  REDACTOR_TIMEOUT_MS: z.coerce.number().int().min(500).max(300_000).default(60_000),
  // Detections below this score are ignored (0-1). Lower masks more.
  REDACTION_SCORE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.3),
  // Pages with a mean OCR word confidence below this (0-100) are refused, never sent.
  REDACTION_MIN_OCR_CONFIDENCE: z.coerce.number().min(0).max(100).default(60),
  // Most pages read per image or PDF part.
  REDACTION_MAX_PAGES: z.coerce.number().int().min(1).max(50).default(10),
});

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly platformEnvironment: string;
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly httpBodyLimit: string;
  readonly readinessCheckTimeoutMs: number;
  // Undefined only when NODE_ENV=test (tests inject an in-process database).
  readonly databaseUrl: string | undefined;
  readonly databasePoolMax: number;
  readonly databaseStatementTimeoutMs: number;
  readonly auditRetentionDays: number;
  readonly aiGateway: AiGatewayConfig;
  readonly retrieval: { readonly maxContentBytes: number };
  readonly web: {
    readonly maxPages: number;
    readonly maxPageBytes: number;
    readonly pageTimeoutMs: number;
    readonly contactUrl: string | undefined;
  };
  readonly jobs: {
    readonly workerConcurrency: number;
    readonly pollIntervalMs: number;
    readonly maxPayloadBytes: number;
    readonly maxQueuedPerProduct: number;
    readonly maxQueuedBytesPerProduct: number;
    readonly runInApi: boolean;
  };
  readonly telemetry: {
    readonly endpoint: string | undefined;
    readonly headers: Secret | undefined;
    readonly serviceName: string;
    readonly metricIntervalMs: number;
  };
  readonly trustProxyHops: number;
  readonly admin: AdminConfig;
  readonly dataPlane: {
    readonly snapshotTtlMs: number;
    readonly snapshotWaitMs: number;
    readonly usageFlushMs: number;
    readonly usageBatch: number;
    readonly usageQueueLimit: number;
    readonly counterCacheMs: number;
    readonly leaseTtlMs: number;
    readonly leaseGraceMs: number;
    readonly compilePollMs: number;
  };
  readonly redaction: {
    readonly url: string | undefined;
    readonly token: Secret | undefined;
    readonly timeoutMs: number;
    readonly scoreThreshold: number;
    readonly minOcrConfidence: number;
    readonly maxPages: number;
  };
  readonly inference: {
    readonly maxAttempts: number;
    readonly maxRetriesPerRoute: number;
    readonly retryBaseDelayMs: number;
    readonly retryMaxDelayMs: number;
    readonly rotationGraceMs: number;
  };
}

export interface AdminConfig {
  // 32-byte key for AES-256-GCM encryption of TOTP secrets.
  readonly encryptionKey: Secret;
  // True when the well-known development key is in use (never in production).
  readonly insecureDevelopmentKey: boolean;
  readonly sessionIdleMs: number;
  readonly sessionMaxMs: number;
  readonly stepUpMs: number;
  readonly cookieSecure: boolean;
  readonly loginMaxPerIp: number;
  readonly loginWindowMs: number;
  readonly lockoutThreshold: number;
  readonly lockoutMs: number;
  readonly mfaIssuer: string;
}

// Development-only key, derived from a public string so it is obviously not a secret. Refused
// in production.
export const INSECURE_DEVELOPMENT_ADMIN_KEY = createHash('sha256')
  .update('praetor-llm insecure development admin key')
  .digest('base64');

function decodeAdminKey(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return undefined;
  const key = Buffer.from(value, 'base64');
  return key.length === 32 ? key : undefined;
}

export type AiGatewayConfig =
  | { readonly kind: 'fake' }
  | {
      readonly kind: 'portkey';
      readonly baseUrl: string;
      readonly inferenceApiKey: Secret;
      readonly provisioningApiKey: Secret;
      readonly workspaceId: string;
      readonly requestTimeoutMs: number;
      // false (default): send x-portkey-debug: false so Portkey keeps metrics but not content.
      readonly storeContent: boolean;
    }
  | {
      readonly kind: 'litellm';
      readonly baseUrl: string;
      readonly inferenceApiKey: Secret;
      readonly provisioningApiKey: Secret;
      readonly requestTimeoutMs: number;
    };

export class ConfigValidationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      `Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}\n` +
        'See .env.example for every supported variable.',
    );
    this.name = 'ConfigValidationError';
  }
}

// Parses and validates the environment. Error messages name variables, never their values.
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const result = envSchema.safeParse(env);
  const problems = result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
  // Cross-variable rules run on the raw env so they are reported alongside per-variable errors.
  if (env.NODE_ENV === 'production' && env.PLATFORM_ENVIRONMENT === undefined) {
    problems.push('PLATFORM_ENVIRONMENT: is required when NODE_ENV=production');
  }
  if (env.NODE_ENV !== 'test' && (env.DATABASE_URL === undefined || env.DATABASE_URL === '')) {
    problems.push('DATABASE_URL: is required (except when NODE_ENV=test)');
  }
  const gateway = env.AI_GATEWAY ?? (env.NODE_ENV === 'production' ? 'portkey' : 'fake');
  if (env.NODE_ENV === 'production' && gateway === 'fake') {
    problems.push('AI_GATEWAY: the fake gateway is not allowed when NODE_ENV=production');
  }
  if (gateway === 'portkey') {
    for (const name of ['PORTKEY_INFERENCE_API_KEY', 'PORTKEY_PROVISIONING_API_KEY', 'PORTKEY_WORKSPACE_ID']) {
      if (env[name] === undefined || env[name] === '') problems.push(`${name}: is required when AI_GATEWAY=portkey`);
    }
  }
  if (gateway === 'litellm') {
    for (const name of ['LITELLM_BASE_URL', 'LITELLM_INFERENCE_API_KEY', 'LITELLM_PROVISIONING_API_KEY']) {
      if (env[name] === undefined || env[name] === '') problems.push(`${name}: is required when AI_GATEWAY=litellm`);
    }
  }
  if (env.REDACTOR_URL !== undefined && env.REDACTOR_URL !== '' && (env.REDACTOR_TOKEN ?? '') === '') {
    problems.push('REDACTOR_TOKEN: is required when REDACTOR_URL is set');
  }
  const adminKey = env.ADMIN_ENCRYPTION_KEY === '' ? undefined : env.ADMIN_ENCRYPTION_KEY;
  if (adminKey !== undefined && decodeAdminKey(adminKey) === undefined) {
    problems.push('ADMIN_ENCRYPTION_KEY: must be 32 random bytes, base64 encoded (openssl rand -base64 32)');
  }
  if (env.NODE_ENV === 'production') {
    if (adminKey === undefined) problems.push('ADMIN_ENCRYPTION_KEY: is required when NODE_ENV=production');
    if (adminKey === INSECURE_DEVELOPMENT_ADMIN_KEY) {
      problems.push('ADMIN_ENCRYPTION_KEY: the development key is not allowed when NODE_ENV=production');
    }
    if (env.ADMIN_COOKIE_SECURE === 'false') {
      problems.push('ADMIN_COOKIE_SECURE: must be true when NODE_ENV=production');
    }
  }
  if (!result.success || problems.length > 0) throw new ConfigValidationError(problems);
  const e = result.data;
  return Object.freeze({
    nodeEnv: e.NODE_ENV,
    platformEnvironment: e.PLATFORM_ENVIRONMENT ?? 'local',
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    httpBodyLimit: e.HTTP_BODY_LIMIT,
    readinessCheckTimeoutMs: e.READINESS_CHECK_TIMEOUT_MS,
    databaseUrl: e.DATABASE_URL,
    databasePoolMax: e.DATABASE_POOL_MAX,
    databaseStatementTimeoutMs: e.DATABASE_STATEMENT_TIMEOUT_MS,
    auditRetentionDays: e.AUDIT_RETENTION_DAYS,
    retrieval: Object.freeze({ maxContentBytes: e.RETRIEVAL_MAX_CONTENT_BYTES }),
    web: Object.freeze({
      maxPages: e.WEB_FETCH_MAX_PAGES,
      maxPageBytes: e.WEB_FETCH_MAX_PAGE_BYTES,
      pageTimeoutMs: e.WEB_FETCH_PAGE_TIMEOUT_MS,
      contactUrl: e.WEB_FETCH_CONTACT_URL === '' ? undefined : e.WEB_FETCH_CONTACT_URL,
    }),
    jobs: Object.freeze({
      workerConcurrency: e.JOBS_WORKER_CONCURRENCY,
      pollIntervalMs: e.JOBS_POLL_INTERVAL_MS,
      maxPayloadBytes: e.JOBS_MAX_PAYLOAD_BYTES,
      maxQueuedPerProduct: e.JOBS_MAX_QUEUED_PER_PRODUCT,
      maxQueuedBytesPerProduct: e.JOBS_MAX_QUEUED_BYTES_PER_PRODUCT,
      runInApi: e.JOBS_RUN_IN_API === 'true',
    }),
    telemetry: Object.freeze({
      endpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/+$/, ''),
      headers:
        e.OTEL_EXPORTER_OTLP_HEADERS === undefined || e.OTEL_EXPORTER_OTLP_HEADERS === ''
          ? undefined
          : new Secret(e.OTEL_EXPORTER_OTLP_HEADERS),
      serviceName: e.OTEL_SERVICE_NAME,
      metricIntervalMs: e.OTEL_METRIC_EXPORT_INTERVAL_MS,
    }),
    trustProxyHops: e.TRUST_PROXY_HOPS,
    admin: Object.freeze({
      encryptionKey: new Secret(adminKey ?? INSECURE_DEVELOPMENT_ADMIN_KEY),
      insecureDevelopmentKey: adminKey === undefined || adminKey === INSECURE_DEVELOPMENT_ADMIN_KEY,
      sessionIdleMs: e.ADMIN_SESSION_IDLE_MINUTES * 60_000,
      sessionMaxMs: e.ADMIN_SESSION_MAX_HOURS * 3_600_000,
      stepUpMs: e.ADMIN_STEP_UP_MINUTES * 60_000,
      cookieSecure: (e.ADMIN_COOKIE_SECURE ?? (e.NODE_ENV === 'production' ? 'true' : 'false')) === 'true',
      loginMaxPerIp: e.ADMIN_LOGIN_MAX_PER_IP,
      loginWindowMs: e.ADMIN_LOGIN_WINDOW_MINUTES * 60_000,
      lockoutThreshold: e.ADMIN_LOCKOUT_THRESHOLD,
      lockoutMs: e.ADMIN_LOCKOUT_MINUTES * 60_000,
      mfaIssuer: e.ADMIN_MFA_ISSUER,
    }),
    dataPlane: Object.freeze({
      snapshotTtlMs: e.DATA_PLANE_SNAPSHOT_TTL_MS,
      snapshotWaitMs: e.DATA_PLANE_SNAPSHOT_WAIT_MS,
      usageFlushMs: e.DATA_PLANE_USAGE_FLUSH_MS,
      usageBatch: e.DATA_PLANE_USAGE_BATCH,
      usageQueueLimit: e.DATA_PLANE_USAGE_QUEUE_LIMIT,
      counterCacheMs: e.DATA_PLANE_COUNTER_CACHE_MS,
      leaseTtlMs: e.DATA_PLANE_LEASE_TTL_MS,
      leaseGraceMs: e.DATA_PLANE_LEASE_GRACE_MS,
      compilePollMs: e.SNAPSHOT_COMPILE_POLL_MS,
    }),
    redaction: Object.freeze({
      url: e.REDACTOR_URL === undefined || e.REDACTOR_URL === '' ? undefined : e.REDACTOR_URL.replace(/\/+$/, ''),
      token: e.REDACTOR_TOKEN === undefined || e.REDACTOR_TOKEN === '' ? undefined : new Secret(e.REDACTOR_TOKEN),
      timeoutMs: e.REDACTOR_TIMEOUT_MS,
      scoreThreshold: e.REDACTION_SCORE_THRESHOLD,
      minOcrConfidence: e.REDACTION_MIN_OCR_CONFIDENCE,
      maxPages: e.REDACTION_MAX_PAGES,
    }),
    inference: Object.freeze({
      maxAttempts: e.AI_MAX_ATTEMPTS,
      maxRetriesPerRoute: e.AI_MAX_RETRIES_PER_ROUTE,
      retryBaseDelayMs: e.AI_RETRY_BASE_DELAY_MS,
      retryMaxDelayMs: e.AI_RETRY_MAX_DELAY_MS,
      rotationGraceMs: e.AI_ROTATION_GRACE_MS,
    }),
    aiGateway: Object.freeze(
      gateway === 'portkey'
        ? {
            kind: 'portkey' as const,
            baseUrl: e.PORTKEY_BASE_URL.replace(/\/+$/, ''),
            inferenceApiKey: new Secret(e.PORTKEY_INFERENCE_API_KEY!),
            provisioningApiKey: new Secret(e.PORTKEY_PROVISIONING_API_KEY!),
            workspaceId: e.PORTKEY_WORKSPACE_ID!,
            requestTimeoutMs: e.PORTKEY_REQUEST_TIMEOUT_MS,
            storeContent: e.PORTKEY_STORE_CONTENT === 'true',
          }
        : gateway === 'litellm'
          ? {
              kind: 'litellm' as const,
              baseUrl: e.LITELLM_BASE_URL!.replace(/\/+$/, ''),
              inferenceApiKey: new Secret(e.LITELLM_INFERENCE_API_KEY!),
              provisioningApiKey: new Secret(e.LITELLM_PROVISIONING_API_KEY!),
              requestTimeoutMs: e.LITELLM_REQUEST_TIMEOUT_MS,
            }
          : { kind: 'fake' as const },
    ),
  });
}
