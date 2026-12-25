import { z } from 'zod';
import { DEFAULT_REDACTION_POLICY, redactionPolicySchema } from '../../ai/contracts/index.js';

// Policy snapshot contract (ADR 0023, docs/contracts/policy-snapshots.md).
//
// The control plane compiles each product's rules (key allowances, model policy narrowing,
// credential fallback, quotas, payers, prompt templates) into resolved documents stored in
// `policy_snapshots`. The data plane only applies them: no hierarchy walking, no joins. Any
// implementation of the data plane reads exactly these documents.
//
// Compatibility: a reader rejects documents whose snapshotVersion it does not know (fail closed).
// Adding an optional field is compatible; anything else needs a new snapshotVersion.
export const SNAPSHOT_VERSION = 2;

// Postgres LISTEN/NOTIFY channels. Payloads are JSON with a version field.
//   praetor_config_changed: a source table changed; payload is the product tenant ID (text).
//   praetor_snapshots:      snapshots of a product were rewritten; payload {"v":1,"productTenantId"}.
export const CONFIG_CHANGED_CHANNEL = 'praetor_config_changed';
export const SNAPSHOTS_CHANNEL = 'praetor_snapshots';

export const snapshotNotificationSchema = z.object({ v: z.literal(1), productTenantId: z.string().min(1) });
export type SnapshotNotification = z.infer<typeof snapshotNotificationSchema>;

export type SnapshotKind = 'api_key' | 'scope';

// Row key of a scope snapshot: "<product>" or "<product>/<customer>". Tenant IDs cannot contain "/".
export function scopeSnapshotKey(productTenantId: string, customerTenantId: string | null): string {
  return customerTenantId === null ? productTenantId : `${productTenantId}/${customerTenantId}`;
}

const id = z.string().min(1).max(128);
const isoTime = z.iso.datetime({ offset: true });

export const apiKeySnapshotSchema = z.strictObject({
  snapshotVersion: z.literal(SNAPSHOT_VERSION),
  organization: z.strictObject({ id, revision: z.number().int().positive() }),
  kind: z.literal('api_key'),
  keyId: z.string().regex(/^[0-9a-f]{24}$/),
  // SHA-256 (hex) of the key secret. The secret itself is never stored anywhere.
  secretHash: z.string().regex(/^[0-9a-f]{64}$/),
  productTenantId: id,
  productActive: z.boolean(),
  status: z.enum(['active', 'revoked']),
  expiresAt: isoTime.nullable(),
  scopes: z.array(z.string()),
  // null: any customer of the product; []: none.
  allowedCustomerTenantIds: z.array(id).nullable(),
  // null: any resource type; []: none.
  allowedResourceTypes: z.array(z.string()).nullable(),
});
export type ApiKeySnapshot = z.infer<typeof apiKeySnapshotSchema>;

const modelSchema = z.strictObject({
  id: z.string(),
  provider: z.string(),
  capabilities: z.array(z.enum(['chat', 'embeddings', 'structured_output', 'image_input', 'document_input'])),
  status: z.enum(['active', 'deprecated', 'disabled']),
  unsupportedParameters: z.array(z.enum(['temperature'])).optional(),
  reasoningEfforts: z.array(z.enum(['low', 'medium', 'high'])).optional(),
  zeroRetentionExcluded: z.strictObject({ source: z.string(), verifiedOn: z.string() }).optional(),
  limits: z.strictObject({
    contextTokens: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    embeddingDimensions: z.number().int().positive().optional(),
  }),
});

const ownerSchema = z.strictObject({ productTenantId: id, customerTenantId: id.nullable() });

const credentialSchema = z.strictObject({
  credentialId: z.string().min(1),
  mode: z.enum(['customer_byok', 'platform_managed']),
  owner: ownerSchema,
  // Opaque to the data plane; only the gateway client interprets it.
  gatewayReference: z.string().min(1),
  rotatedAt: isoTime.nullable(),
  // The owner attested zero data retention on the provider account (ADR 0027).
  zeroRetentionAttested: z.boolean().default(false),
});

const payer = z.enum(['provider_direct', 'product_tenant', 'customer_tenant', 'platform']);

const quotaSchema = z.strictObject({
  level: z.enum(['product', 'customer']),
  window: z.enum(['day', 'month']),
  maxRequests: z.number().int().positive().nullable(),
  maxTokens: z.number().int().positive().nullable(),
  maxConcurrent: z.number().int().positive().nullable(),
});

const promptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('active'),
    capability: z.string(),
    messages: z.array(z.strictObject({ role: z.enum(['system', 'user', 'assistant']), content: z.string() })),
    variables: z.array(
      z.strictObject({ name: z.string(), required: z.boolean(), maxLength: z.number().int().positive() }),
    ),
    outputSchema: z.record(z.string(), z.unknown()).nullable(),
  }),
  // Draft or retired: the version exists but must not render.
  z.strictObject({ status: z.literal('inactive') }),
]);

export const scopeSnapshotSchema = z.strictObject({
  snapshotVersion: z.literal(SNAPSHOT_VERSION),
  organization: z.strictObject({ id, revision: z.number().int().positive() }),
  kind: z.literal('scope'),
  productTenantId: id,
  customerTenantId: id.nullable(),
  // The product (and, for a customer scope, the customer) is active.
  active: z.boolean(),
  catalogVersion: z.string(),
  // The platform catalog (disabled models removed), so a reader can tell "not on this platform"
  // (validation) from "not allowed by policy" (policy_denied).
  catalog: z.array(modelSchema),
  // Effective allowlist: catalog ∩ product policy ∩ customer policy, in catalog order.
  allowedModelIds: z.array(z.string()),
  // Most specific default per routable model capability (customer → product → platform).
  defaults: z.strictObject({ chat: z.string().optional(), embeddings: z.string().optional() }),
  // Ordered, already narrowed to the allowlist.
  fallbacks: z.strictObject({ chat: z.array(z.string()).optional(), embeddings: z.array(z.string()).optional() }),
  // The credential this scope uses per provider, after the credential fallback rule.
  credentials: z.record(z.string(), credentialSchema),
  // Product-wide limits and, for a customer scope, the customer's own.
  quotas: z.array(quotaSchema),
  // Who pays, per credential mode, after customer → product → platform default.
  payers: z.strictObject({ customer_byok: payer, platform_managed: payer }),
  // "<name>@<version>" → template; the scope's own versions shadow the product's.
  prompts: z.record(z.string(), promptSchema),
  // Product policy: requests marked as personal data are accepted (ADR 0027).
  personalDataMode: z.boolean().default(false),
  // Product policy: PII redaction before the gateway (ADR 0029). Absent in older documents = off.
  redaction: redactionPolicySchema.default(DEFAULT_REDACTION_POLICY),
});
export type ScopeSnapshot = z.infer<typeof scopeSnapshotSchema>;
export type SnapshotCredential = z.infer<typeof credentialSchema>;
export type SnapshotQuota = z.infer<typeof quotaSchema>;
export type SnapshotPrompt = z.infer<typeof promptSchema>;
export type SnapshotPayer = z.infer<typeof payer>;

export function promptSnapshotKey(name: string, version: number): string {
  return `${name}@${version}`;
}
