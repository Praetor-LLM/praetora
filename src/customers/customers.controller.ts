import { Body, Controller, Header, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { Ctx, type RequestContext, RequireScopes } from '../platform-auth/index.js';
import { ID_PATTERN } from '../tenancy/index.js';
import { CustomerService } from './customer.service.js';

const customerId = z.string().regex(ID_PATTERN, 'must be letters, digits, ".", "_", ":" or "-" (max 128)');
const createCustomerSchema = z.strictObject({
  id: customerId,
  parentCustomerTenantId: customerId.nullable().default(null),
});

export interface CustomerResponse {
  readonly id: string;
  readonly parentCustomerTenantId: string | null;
  readonly status: string;
}

// POST /v1/customers: a product creates one of its own customer tenants (ADR 0025).
@Controller('customers')
export class CustomersController {
  constructor(private readonly customers: CustomerService) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  @RequireScopes('customers:manage')
  async create(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(createCustomerSchema)) body: z.output<typeof createCustomerSchema>,
  ): Promise<CustomerResponse> {
    const customer = await this.customers.create(ctx, body);
    return { id: customer.id, parentCustomerTenantId: customer.parentCustomerTenantId, status: customer.status };
  }
}
