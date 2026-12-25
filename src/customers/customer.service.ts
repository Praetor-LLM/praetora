import { ResourceAllocation } from '../admin-auth/index.js';
import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { AuditEventRepository } from '../audit/index.js';
import { type ApiErrorPayload } from '../common/http/api-error.js';
import { type RequestContext } from '../platform-auth/index.js';
import {
  AuthorizationService,
  type CustomerTenant,
  TenancyRepository,
  tenantScopeFromContext,
} from '../tenancy/index.js';

export interface NewCustomer {
  readonly id: string;
  readonly parentCustomerTenantId: string | null;
}

// Customer tenants created by the product itself (ADR 0025). The product comes from the caller's
// trusted context; only product-level callers with customers:manage may create one.
@Injectable()
export class CustomerService {
  constructor(
    private readonly tenancy: TenancyRepository,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditEventRepository,
    private readonly capacity: ResourceAllocation,
  ) {}

  async create(ctx: RequestContext, input: NewCustomer): Promise<CustomerTenant> {
    // Scope first, so a caller without customers:manage learns nothing else.
    await this.authz.authorizeOrThrow(ctx, 'customers:manage');
    if (ctx.customerTenantId !== null || ctx.resourceScope !== null) {
      const payload: ApiErrorPayload = {
        code: 'product_level_required',
        message: 'Customers are created at product level: send no customer or resource headers',
      };
      throw new ForbiddenException(payload);
    }
    const scope = tenantScopeFromContext(ctx);

    if ((await this.tenancy.getCustomerTenant(scope, input.id)) !== undefined) throw customerExists();
    if (input.parentCustomerTenantId !== null) {
      if (input.parentCustomerTenantId === input.id) {
        throw invalidParent('must differ from the customer');
      }
      // Looked up in the caller's product only: another product's customer is "no such customer".
      if ((await this.tenancy.getCustomerTenant(scope, input.parentCustomerTenantId)) === undefined) {
        throw invalidParent('no such customer in this product');
      }
    }

    let customer: CustomerTenant;
    try {
      customer = await this.capacity.customer(scope, input, {
        correlationId: ctx.correlationId,
        id: ctx.principal.kind === 'console_user' ? ctx.principal.userId : null,
        username: ctx.principal.kind === 'console_user' ? ctx.principal.username : 'product_api_key',
      });
    } catch (err) {
      // Two concurrent requests for the same ID: the loser gets the same answer as a later retry.
      if (isUniqueViolation(err)) throw customerExists();
      throw err;
    }
    await this.audit.append(scope, {
      action: 'customer_tenant.created',
      targetType: 'customer_tenant',
      targetId: customer.id,
      outcome: 'success',
      actorId: ctx.actorId,
      apiKeyId: ctx.principal.apiKeyId,
      correlationId: ctx.correlationId,
      metadata: {},
    });
    return customer;
  }
}

function customerExists(): ConflictException {
  const payload: ApiErrorPayload = {
    code: 'customer_exists',
    message: 'A customer with this ID already exists in the product',
  };
  return new ConflictException(payload);
}

function invalidParent(message: string): BadRequestException {
  const payload: ApiErrorPayload = {
    code: 'validation_failed',
    message: 'Request validation failed',
    details: [{ path: 'parentCustomerTenantId', message }],
  };
  return new BadRequestException(payload);
}

// PostgreSQL unique_violation, raised directly by the driver or wrapped by Drizzle.
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e !== null && typeof e === 'object' && depth < 3; depth++) {
    if ((e as { code?: unknown }).code === '23505') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
