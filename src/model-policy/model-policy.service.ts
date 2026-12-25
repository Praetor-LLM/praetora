import { BadRequestException, Injectable } from '@nestjs/common';
import {
  type AIModel,
  DEFAULT_REDACTION_POLICY,
  type ModelCapability,
  type RedactionPolicy,
} from '../ai/contracts/index.js';
import { AuditEventRepository } from '../audit/index.js';
import { type ApiErrorDetail, type ApiErrorPayload } from '../common/http/api-error.js';
import { CREDENTIAL_PROVIDERS, type CredentialProvider } from '../gateway/index.js';
import { type RequestContext } from '../platform-auth/index.js';
import {
  AuthorizationService,
  TenancyRepository,
  type PlatformAction,
  tenantScopeFromContext,
  type TenantScope,
  trustedProductScope,
} from '../tenancy/index.js';
import { ModelCatalog, ROUTABLE_CAPABILITIES } from './model-catalog.js';
import {
  type CredentialFallback,
  type ModelPolicy,
  ModelPolicyRepository,
  type StoredModelPolicy,
} from './model-policy.repository.js';

export type RoutableCapability = (typeof ROUTABLE_CAPABILITIES)[number];
export type PolicySource = 'customer' | 'product' | 'platform';

// The policy that applies to a request: catalog ∩ product allowlist ∩ customer allowlist, the
// most specific default per capability, and the credential fallback rule.
export interface EffectivePolicy {
  readonly allowedModels: readonly AIModel[];
  readonly defaults: Readonly<Partial<Record<RoutableCapability, { modelId: string; source: PolicySource }>>>;
  // Ordered fallback models per capability (customer's list if set, else the product's), already
  // narrowed to the effective allowlist.
  readonly fallbacks: Readonly<Partial<Record<RoutableCapability, readonly string[]>>>;
  readonly credentialFallback: CredentialFallback;
  // Providers whose product credential a customer may use; empty when the fallback is 'none'.
  readonly fallbackProviders: readonly CredentialProvider[];
  // Set by the product policy only; customers inherit it and cannot enable it themselves.
  readonly personalDataMode: boolean;
  // Product policy only (ADR 0029); customers inherit it.
  readonly redaction: RedactionPolicy;
}

export interface PolicyView {
  readonly level: 'product' | 'customer';
  readonly policy: ModelPolicy | null;
  readonly updatedAt: Date | null;
  readonly effective: EffectivePolicy;
  readonly catalogVersion: string;
}

export const EMPTY_MODEL_POLICY: ModelPolicy = {
  allowedModels: null,
  defaultModels: {},
  fallbackModels: {},
  credentialFallback: null,
  fallbackProviders: null,
  personalDataMode: false,
  redaction: DEFAULT_REDACTION_POLICY,
};

// Model selection policy. Product and customer policies are data, set through the API
// with `models:manage`; platform defaults are the reviewed catalog. Customer policies can only
// narrow what the product allows.
@Injectable()
export class ModelPolicyService {
  constructor(
    private readonly tenancy: TenancyRepository,
    private readonly catalog: ModelCatalog,
    private readonly repository: ModelPolicyRepository,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditEventRepository,
  ) {}

  // Effective policy for the caller's product/customer. Resource-scoped callers use their
  // customer's (or product's) policy: resources have no policy of their own.
  async effective(ctx: RequestContext): Promise<EffectivePolicy> {
    const product = (await this.repository.get(trustedProductScope(ctx.productTenantId))) ?? EMPTY_MODEL_POLICY;
    const customer =
      ctx.customerTenantId === null
        ? EMPTY_MODEL_POLICY
        : ((await this.repository.get(this.customerScope(ctx))) ?? EMPTY_MODEL_POLICY);
    return effectivePolicy(this.catalog, product, customer, await this.organizationModels(ctx));
  }

  async view(ctx: RequestContext): Promise<PolicyView> {
    const scope = await this.ownerScope(ctx, 'models:read');
    const own = await this.repository.get(scope);
    return {
      level: scope.customerTenantId === null ? 'product' : 'customer',
      policy: own === undefined ? null : stripStored(own),
      updatedAt: own?.updatedAt ?? null,
      effective: await this.effective(ctx),
      catalogVersion: this.catalog.version,
    };
  }

  async listModels(ctx: RequestContext): Promise<{ effective: EffectivePolicy; catalogVersion: string }> {
    await this.authz.authorizeOrThrow(ctx, 'models:read');
    return { effective: await this.effective(ctx), catalogVersion: this.catalog.version };
  }

  // Replaces the policy at the caller's level (product, or the customer in the tenant header).
  async put(ctx: RequestContext, policy: ModelPolicy): Promise<PolicyView> {
    const scope = await this.ownerScope(ctx, 'models:manage');
    const product =
      scope.customerTenantId === null
        ? policy
        : ((await this.repository.get(trustedProductScope(ctx.productTenantId))) ?? EMPTY_MODEL_POLICY);
    const customer = scope.customerTenantId === null ? EMPTY_MODEL_POLICY : policy;
    const ceiling = await this.organizationModels(ctx);
    const problems = this.validate(
      policy,
      effectivePolicy(this.catalog, product, customer, ceiling),
      scope.customerTenantId !== null,
      product,
      ceiling,
    );
    if (problems.length > 0) {
      const payload: ApiErrorPayload = {
        code: 'invalid_model_policy',
        message: 'The model policy is not valid',
        details: problems,
      };
      throw new BadRequestException(payload);
    }
    await this.repository.put(scope, policy);
    await this.audit.append(scope, {
      action: 'model_policy.updated',
      targetType: 'model_policy',
      targetId: null,
      outcome: 'success',
      actorId: ctx.actorId,
      apiKeyId: ctx.principal.apiKeyId,
      correlationId: ctx.correlationId,
      metadata: {
        allowed_models: policy.allowedModels === null ? 'any' : policy.allowedModels.join(',').slice(0, 256),
        catalog_version: this.catalog.version,
        product_fallback: policy.credentialFallback ?? 'inherit',
        fallback_providers: policy.fallbackProviders === null ? 'any' : policy.fallbackProviders.join(','),
        personal_data_mode: policy.personalDataMode,
        redaction_mode: policy.redaction.mode,
      },
    });
    return this.view(ctx);
  }

  private async organizationModels(ctx: RequestContext) {
    const product = await this.tenancy.runtimeProduct(ctx.productTenantId);
    return product?.status === 'active' ? product.allowedModels : [];
  }

  private validate(
    policy: ModelPolicy,
    effective: EffectivePolicy,
    customerLevel: boolean,
    product: ModelPolicy,
    ceiling: readonly string[] | null,
  ): ApiErrorDetail[] {
    const problems: ApiErrorDetail[] = [];
    for (const [i, id] of (policy.allowedModels ?? []).entries()) {
      if (this.catalog.get(id) === undefined) problems.push({ path: `allowedModels.${i}`, message: 'unknown model' });
      else if (ceiling !== null && !ceiling.includes(id))
        problems.push({ path: `allowedModels.${i}`, message: 'not allowed by the organization policy' });
      else if (customerLevel && product.allowedModels !== null && !product.allowedModels.includes(id)) {
        problems.push({ path: `allowedModels.${i}`, message: 'not allowed by the product policy' });
      }
    }
    if (
      customerLevel &&
      policy.credentialFallback === 'product' &&
      (product.credentialFallback ?? 'none') !== 'product'
    ) {
      problems.push({ path: 'credentialFallback', message: 'not allowed by the product policy' });
    }
    for (const [i, provider] of (policy.fallbackProviders ?? []).entries()) {
      if (customerLevel && product.fallbackProviders !== null && !product.fallbackProviders.includes(provider)) {
        problems.push({ path: `fallbackProviders.${i}`, message: 'not allowed by the product policy' });
      }
    }
    if (customerLevel && policy.personalDataMode) {
      problems.push({ path: 'personalDataMode', message: 'can only be enabled on the product policy' });
    }
    if (customerLevel && JSON.stringify(policy.redaction) !== JSON.stringify(DEFAULT_REDACTION_POLICY)) {
      problems.push({ path: 'redaction', message: 'can only be set on the product policy' });
    }
    for (const [capability, id] of Object.entries(policy.defaultModels)) {
      const path = `defaultModels.${capability}`;
      const model = this.catalog.get(id);
      if (!(ROUTABLE_CAPABILITIES as readonly string[]).includes(capability)) {
        problems.push({ path, message: 'unknown model capability' });
      } else if (model === undefined) {
        problems.push({ path, message: 'unknown model' });
      } else if (!model.capabilities.includes(capability as ModelCapability)) {
        problems.push({ path, message: 'model does not support this capability' });
      } else if (!effective.allowedModels.some((m) => m.id === id)) {
        problems.push({ path, message: 'model is not in the effective allowlist' });
      }
    }
    for (const [capability, ids] of Object.entries(policy.fallbackModels)) {
      ids.forEach((id, i) => {
        const path = `fallbackModels.${capability}.${i}`;
        const model = this.catalog.get(id);
        if (!(ROUTABLE_CAPABILITIES as readonly string[]).includes(capability)) {
          problems.push({ path, message: 'unknown model capability' });
        } else if (model === undefined) {
          problems.push({ path, message: 'unknown model' });
        } else if (!model.capabilities.includes(capability as ModelCapability)) {
          problems.push({ path, message: 'model does not support this capability' });
        } else if (!effective.allowedModels.some((m) => m.id === id)) {
          problems.push({ path, message: 'model is not in the effective allowlist' });
        }
      });
    }
    return problems;
  }

  // Policies are owned by a product or a customer, never a resource scope.
  private async ownerScope(ctx: RequestContext, action: PlatformAction): Promise<TenantScope> {
    await this.authz.authorizeOrThrow(ctx, action);
    if (ctx.resourceScope !== null) {
      const payload: ApiErrorPayload = {
        code: 'model_policy_scope_not_supported',
        message: 'Model policies are managed at product or customer tenant level, not for a resource scope',
      };
      throw new BadRequestException(payload);
    }
    return tenantScopeFromContext(ctx);
  }

  private customerScope(ctx: RequestContext): TenantScope {
    return tenantScopeFromContext({ ...ctx, resourceScope: null });
  }
}

// catalog ∩ product allowlist ∩ customer allowlist, the most specific default per capability,
// fallbacks narrowed to the allowlist, and the narrow-only credential fallback rule. Pure: the
// policy snapshot compiler uses it too (ADR 0023).
export function effectivePolicy(
  catalog: ModelCatalog,
  product: ModelPolicy,
  customer: ModelPolicy,
  ceiling: readonly string[] | null = null,
): EffectivePolicy {
  const allowed = catalog
    .list()
    .filter((m) => ceiling === null || ceiling.includes(m.id))
    .filter((m) => product.allowedModels === null || product.allowedModels.includes(m.id))
    .filter((m) => customer.allowedModels === null || customer.allowedModels.includes(m.id));
  const defaults: Partial<Record<RoutableCapability, { modelId: string; source: PolicySource }>> = {};
  for (const capability of ROUTABLE_CAPABILITIES) {
    const fromCustomer = customer.defaultModels[capability];
    const fromProduct = product.defaultModels[capability];
    const fromPlatform = catalog.platformDefault(capability);
    const selected = fromCustomer ?? fromProduct ?? fromPlatform;
    if (selected !== undefined && ceiling !== null && !ceiling.includes(selected)) continue;
    if (fromCustomer !== undefined) defaults[capability] = { modelId: fromCustomer, source: 'customer' };
    else if (fromProduct !== undefined) defaults[capability] = { modelId: fromProduct, source: 'product' };
    else if (fromPlatform !== undefined) defaults[capability] = { modelId: fromPlatform, source: 'platform' };
  }
  const fallbacks: Partial<Record<RoutableCapability, readonly string[]>> = {};
  for (const capability of ROUTABLE_CAPABILITIES) {
    const list = customer.fallbackModels[capability] ?? product.fallbackModels[capability];
    if (list !== undefined) fallbacks[capability] = list.filter((id) => allowed.some((m) => m.id === id));
  }
  // Narrow-only: a customer may opt out ('none') or list fewer providers, but never opt in to a
  // product credential the product has not shared.
  const credentialFallback =
    (product.credentialFallback ?? 'none') === 'product' && customer.credentialFallback !== 'none' ? 'product' : 'none';
  return {
    allowedModels: allowed,
    defaults,
    fallbacks,
    personalDataMode: product.personalDataMode,
    redaction: product.redaction,
    credentialFallback,
    fallbackProviders:
      credentialFallback === 'none'
        ? []
        : CREDENTIAL_PROVIDERS.filter((p) =>
            [product, customer].every((l) => l.fallbackProviders === null || l.fallbackProviders.includes(p)),
          ),
  };
}

function stripStored(policy: StoredModelPolicy): ModelPolicy {
  return {
    allowedModels: policy.allowedModels,
    defaultModels: policy.defaultModels,
    fallbackModels: policy.fallbackModels,
    credentialFallback: policy.credentialFallback,
    fallbackProviders: policy.fallbackProviders,
    personalDataMode: policy.personalDataMode,
    redaction: policy.redaction,
  };
}
