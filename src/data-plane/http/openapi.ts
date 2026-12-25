import { z } from 'zod';
import {
  AI_ERROR_CODES,
  aiRequestSchema,
  REDACTION_DOCUMENT_MODES,
  REDACTION_LANGUAGES,
  textEmbedInputSchema,
  textGenerateInputSchema,
} from '../../ai/contracts/index.js';
import { CORRELATION_ID_HEADER } from '../../common/http/correlation-id.js';
import { TENANT_HEADERS } from '../../common/tenant-claims.js';
import { STREAM_EVENT_VERSION } from '../contracts/stream-events.js';
import { AI_ERROR_HTTP_STATUS } from './ai-http.js';
import { DATA_PLANE_ERRORS } from './data-plane-errors.js';

// The published contract of the live path, /v1/ai/* (ADR 0023): docs/contracts/openapi.json is
// generated from this function and pinned by openapi.spec.ts, so the document cannot drift from
// the validators and error tables it is built from. Any data-plane implementation must satisfy the same document and the black-box suite in test/contract.

export const API_KEY_FORMAT = '^prt_[a-z0-9-]{1,32}_[0-9a-f]{24}_[0-9a-f]{64}$';

const jsonSchema = (schema: z.ZodType) => {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return rest;
};

// Codes the data plane can return outside the ai_* family, with their HTTP status.
const PLATFORM_ERRORS: readonly { code: string; status: number }[] = [
  { code: DATA_PLANE_ERRORS.unauthenticated.code, status: 401 },
  { code: DATA_PLANE_ERRORS.tenantContextDenied.code, status: 403 },
  { code: DATA_PLANE_ERRORS.insufficientScope.code, status: 403 },
  { code: 'validation_failed', status: 400 },
  { code: 'bad_request', status: 400 },
  { code: 'payload_too_large', status: 413 },
  { code: 'unsupported_media_type', status: 415 },
  { code: DATA_PLANE_ERRORS.snapshotUnavailable.code, status: 503 },
  { code: 'internal_error', status: 500 },
];

export function errorCatalog(): { code: string; status: number }[] {
  return [
    ...AI_ERROR_CODES.map((code) => ({ code: `ai_${code}`, status: AI_ERROR_HTTP_STATUS[code] })),
    ...PLATFORM_ERRORS,
  ].sort((a, b) => a.status - b.status || a.code.localeCompare(b.code));
}

const usage = {
  type: 'object',
  required: ['source'],
  additionalProperties: false,
  properties: {
    source: { enum: ['provider_reported', 'gateway_reported', 'platform_estimate', 'unavailable'] },
    inputTokens: { type: 'integer', minimum: 0 },
    outputTokens: { type: 'integer', minimum: 0 },
    totalTokens: { type: 'integer', minimum: 0 },
    cachedInputTokens: { type: 'integer', minimum: 0 },
    reasoningTokens: { type: 'integer', minimum: 0 },
  },
};

const attempt = {
  type: 'object',
  required: ['attemptNumber', 'modelId', 'outcome', 'durationMs', 'usage'],
  additionalProperties: false,
  properties: {
    attemptNumber: { type: 'integer', minimum: 1 },
    modelId: { type: 'string' },
    outcome: { enum: ['success', ...AI_ERROR_CODES] },
    durationMs: { type: 'integer', minimum: 0 },
    usage: { $ref: '#/components/schemas/Usage' },
    providerRequestId: { type: 'string' },
  },
};

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const capabilityRef = {
  type: 'object',
  required: ['id', 'version'],
  additionalProperties: false,
  properties: { id: { type: 'string' }, version: { type: 'integer', minimum: 1 } },
};
const modelRef = {
  type: 'object',
  required: ['id', 'provider'],
  additionalProperties: false,
  properties: { id: { type: 'string' }, provider: { type: 'string' } },
};
const promptRef = {
  type: 'object',
  required: ['name', 'version'],
  additionalProperties: false,
  properties: { name: { type: 'string' }, version: { type: 'integer', minimum: 1 } },
};

const header = (description: string, schema: object = { type: 'string' }) => ({ description, schema });

export function buildOpenApi(): Record<string, unknown> {
  const errors = errorCatalog();
  const statuses = [...new Set(errors.map((e) => e.status))].sort((a, b) => a - b);
  const errorResponses = Object.fromEntries(
    statuses.map((status) => [
      String(status),
      {
        description: `Error: ${errors
          .filter((e) => e.status === status)
          .map((e) => e.code)
          .join(', ')}`,
        headers: {
          [CORRELATION_ID_HEADER]: { $ref: '#/components/headers/RequestId' },
          ...((status === 429 || status === 503) && { 'retry-after': { $ref: '#/components/headers/RetryAfter' } }),
        },
        content: { 'application/json': { schema: ref('ErrorEnvelope') } },
      },
    ]),
  );
  const parameters = [
    { $ref: '#/components/parameters/CustomerTenant' },
    { $ref: '#/components/parameters/ResourceType' },
    { $ref: '#/components/parameters/ResourceId' },
    { $ref: '#/components/parameters/Actor' },
    { $ref: '#/components/parameters/RequestId' },
  ];
  const successHeaders = {
    [CORRELATION_ID_HEADER]: { $ref: '#/components/headers/RequestId' },
    'server-timing': { $ref: '#/components/headers/ServerTiming' },
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Praetor LLM data plane',
      version: '1',
      description:
        'The live AI path (/v1/ai/*). Products authenticate with a platform API key; tenant identity comes only ' +
        'from the key, and the optional tenant headers are claims validated against it. Errors use one envelope ' +
        'and stable codes. Format and versioning rules: ADR 0023.',
    },
    servers: [{ url: '/v1' }],
    security: [{ PlatformApiKey: [] }],
    paths: {
      '/ai/invoke': {
        post: {
          operationId: 'invoke',
          summary: 'Run a capability and return the whole result',
          parameters,
          requestBody: { required: true, content: { 'application/json': { schema: ref('AIRequest') } } },
          responses: {
            '200': {
              description: 'Normalized result with usage and attempts',
              headers: successHeaders,
              content: { 'application/json': { schema: ref('AIResponse') } },
            },
            ...errorResponses,
          },
        },
      },
      '/ai/stream': {
        post: {
          operationId: 'stream',
          summary: 'Run a chat capability and stream the output as server-sent events',
          description:
            'Chat capabilities without structured output. Failures before the first event are JSON errors with ' +
            'the status of their code. After `start`, the stream ends with exactly one `done` or `error` event; ' +
            'retries and fallbacks happen only before the first delta. Each event is ' +
            '`event: <type>\\ndata: <one-line JSON>\\n\\n`.',
          parameters,
          requestBody: { required: true, content: { 'application/json': { schema: ref('AIRequest') } } },
          responses: {
            '200': {
              description: 'text/event-stream of StreamEvent: start, delta*, then done or error',
              headers: {
                ...successHeaders,
                'cache-control': header('Always `no-cache, no-transform`.'),
              },
              content: { 'text/event-stream': { schema: ref('StreamEvent') } },
            },
            ...errorResponses,
          },
        },
      },
    },
    components: {
      securitySchemes: {
        PlatformApiKey: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'prt_<environment>_<keyId>_<secret>',
          description:
            `Authorization: Bearer <key>, matching ${API_KEY_FORMAT}. keyId is 24 hex characters; the secret is 64 ` +
            'hex characters, stored only as its SHA-256 (hex) and compared in constant time. A key works only in ' +
            'the environment it was issued for.',
        },
      },
      parameters: {
        CustomerTenant: {
          name: TENANT_HEADERS.customerTenantId,
          in: 'header',
          description: 'Customer tenant the request acts for. A claim: checked against the key and stored tenants.',
          schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' },
        },
        ResourceType: {
          name: TENANT_HEADERS.resourceType,
          in: 'header',
          description: 'Resource scope type; sent together with x-resource-id. A claim checked against the key.',
          schema: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' },
        },
        ResourceId: {
          name: TENANT_HEADERS.resourceId,
          in: 'header',
          description: 'Resource scope ID; sent together with x-resource-type.',
          schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' },
        },
        Actor: {
          name: TENANT_HEADERS.actorId,
          in: 'header',
          description: 'End user or system acting, for attribution only. Never used for authorization.',
          schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' },
        },
        RequestId: {
          name: CORRELATION_ID_HEADER,
          in: 'header',
          description: 'Caller correlation ID; echoed back and in every error. Generated when absent or invalid.',
          schema: { type: 'string', maxLength: 128 },
        },
      },
      headers: {
        RequestId: header('Correlation ID of this request (the caller’s, or generated).'),
        ServerTiming: header(
          'W3C Server-Timing with stage durations (auth, snapshot, quota, dispatch, redaction, gateway, backoff, usage) and `overhead` ' +
            '(wall time minus gateway wait, redaction and retry backoff), in milliseconds.',
        ),
        RetryAfter: header('Seconds to wait before retrying (also `error.retryAfterMs`).', { type: 'integer' }),
      },
      schemas: {
        AIRequest: jsonSchema(aiRequestSchema),
        TextGenerateInput: jsonSchema(textGenerateInputSchema),
        TextEmbedInput: jsonSchema(textEmbedInputSchema),
        Usage: usage,
        ProviderAttempt: attempt,
        AIOutput: {
          oneOf: [
            {
              type: 'object',
              required: ['type', 'text'],
              additionalProperties: false,
              properties: { type: { const: 'text' }, text: { type: 'string' } },
            },
            {
              type: 'object',
              required: ['type', 'value'],
              additionalProperties: false,
              properties: { type: { const: 'json' }, value: {} },
            },
            {
              type: 'object',
              required: ['type', 'dimensions', 'vectors'],
              additionalProperties: false,
              properties: {
                type: { const: 'embeddings' },
                dimensions: { type: 'integer', minimum: 1 },
                vectors: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
              },
            },
          ],
        },
        AIResponse: {
          type: 'object',
          required: ['requestId', 'correlationId', 'capability', 'model', 'output', 'truncated', 'usage', 'attempts'],
          additionalProperties: false,
          properties: {
            requestId: { type: 'string', format: 'uuid' },
            correlationId: { type: 'string' },
            capability: capabilityRef,
            model: modelRef,
            prompt: promptRef,
            output: ref('AIOutput'),
            finishReason: { type: 'string', enum: ['stop', 'length', 'other'] },
            truncated: { type: 'boolean' },
            usage: ref('Usage'),
            attempts: { type: 'array', minItems: 1, items: ref('ProviderAttempt') },
            redaction: ref('RedactionSummary'),
          },
        },
        RedactionSummary: {
          description:
            'Present when PII was redacted before the gateway (ADR 0029). Counts by entity type only: never values, positions or placeholders.',
          type: 'object',
          required: ['applied', 'engine', 'language', 'entities'],
          additionalProperties: false,
          properties: {
            applied: { const: true },
            engine: { type: 'string', enum: ['full', 'rules'] },
            language: { type: 'string', enum: [...REDACTION_LANGUAGES] },
            documentMode: { type: 'string', enum: [...REDACTION_DOCUMENT_MODES] },
            entities: { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } },
            restored: { type: 'integer', minimum: 0 },
            unresolved: { type: 'integer', minimum: 0 },
          },
        },
        ErrorEnvelope: {
          type: 'object',
          required: ['error'],
          additionalProperties: false,
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'correlationId'],
              additionalProperties: false,
              properties: {
                code: { enum: errors.map((e) => e.code) },
                message: { type: 'string' },
                correlationId: { type: 'string' },
                retryable: { type: 'boolean' },
                retryAfterMs: { type: 'integer', minimum: 0 },
                detail: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    reason: { type: 'string', enum: ['client_timeout', 'provider_timeout'] },
                    providerStatus: { type: 'integer', minimum: 400, maximum: 599 },
                  },
                },
                details: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['path', 'message'],
                    additionalProperties: false,
                    properties: { path: { type: 'string' }, message: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
        StreamEvent: {
          description: `Stream event format version ${STREAM_EVENT_VERSION}: the SSE \`event\` name is \`type\`; \`data\` is the JSON object without \`type\`.`,
          oneOf: [ref('StreamStart'), ref('StreamDelta'), ref('StreamDone'), ref('StreamError')],
        },
        StreamStart: {
          type: 'object',
          required: ['type', 'v', 'requestId', 'correlationId', 'capability', 'model'],
          additionalProperties: false,
          properties: {
            type: { const: 'start' },
            v: { const: STREAM_EVENT_VERSION },
            requestId: { type: 'string', format: 'uuid' },
            correlationId: { type: 'string' },
            capability: capabilityRef,
            model: modelRef,
            prompt: promptRef,
          },
        },
        StreamDelta: {
          type: 'object',
          required: ['type', 'text'],
          additionalProperties: false,
          properties: { type: { const: 'delta' }, text: { type: 'string' } },
        },
        StreamDone: {
          type: 'object',
          required: ['type', 'usage', 'attempts'],
          additionalProperties: false,
          properties: {
            type: { const: 'done' },
            usage: ref('Usage'),
            attempts: { type: 'array', minItems: 1, items: ref('ProviderAttempt') },
            redaction: ref('RedactionSummary'),
          },
        },
        StreamError: {
          type: 'object',
          required: ['type', 'error'],
          additionalProperties: false,
          properties: {
            type: { const: 'error' },
            error: {
              type: 'object',
              required: ['code', 'message', 'retryable', 'correlationId'],
              additionalProperties: false,
              properties: {
                code: { enum: errors.filter((e) => e.code.startsWith('ai_')).map((e) => e.code) },
                message: { type: 'string' },
                retryable: { type: 'boolean' },
                correlationId: { type: 'string' },
              },
            },
          },
        },
      },
    },
  };
}
