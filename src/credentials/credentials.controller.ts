import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { MODEL_ID_PATTERN } from '../ai/contracts/index.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { Secret } from '../config/index.js';
import { CREDENTIAL_PROVIDERS, isSearchProvider } from '../gateway/index.js';
import { Ctx, type RequestContext, RequireScopes } from '../platform-auth/index.js';
import { type StoredCredential } from './credential.repository.js';
import { CredentialService } from './credential.service.js';

// Provider keys: printable ASCII without whitespace, bounded. Wrapped in Secret immediately so the
// value cannot reach logs or responses. Validation messages never include the submitted value.
const apiKeySchema = z
  .string()
  .min(8, 'must be at least 8 characters')
  .max(512, 'must be at most 512 characters')
  .regex(/^[\x21-\x7e]+$/, 'must be printable ASCII without whitespace')
  .transform((value) => new Secret(value));

const createCredentialSchema = z
  .strictObject({
    provider: z.enum(CREDENTIAL_PROVIDERS),
    apiKey: apiKeySchema,
    defaultModel: z.string().regex(MODEL_ID_PATTERN, 'must be a model ID such as openai/gpt-4o-mini').optional(),
  })
  .refine((c) => c.defaultModel === undefined || !isSearchProvider(c.provider), {
    path: ['defaultModel'],
    message: 'does not apply to a search provider',
  });

// The attestation needs an explicit confirmation in the body, never an empty POST.
const attestSchema = z.strictObject({ confirm: z.literal(true) });

const rotateCredentialSchema = z.strictObject({ apiKey: apiKeySchema });

export interface CredentialResponse {
  readonly id: string;
  readonly provider: string;
  readonly mode: string;
  readonly status: string;
  readonly keyHint: string | null;
  readonly defaultModel: string | null;
  readonly customerTenantId: string | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rotatedAt: string | null;
  // When the owner attested zero data retention on the provider account (ADR 0027), if they did.
  readonly zeroRetentionAttestedAt: string | null;
}

// Safe view: never the key, never the gateway reference.
function toResponse(c: StoredCredential): CredentialResponse {
  return {
    id: c.id,
    provider: c.provider,
    mode: c.mode,
    status: c.status,
    keyHint: c.keyHint,
    defaultModel: c.defaultModel,
    customerTenantId: c.owner.customerTenantId,
    lastErrorCode: c.lastErrorCode,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    rotatedAt: c.rotatedAt?.toISOString() ?? null,
    zeroRetentionAttestedAt: c.zeroRetentionAttestedAt?.toISOString() ?? null,
  };
}

// BYOK credential lifecycle (docs/credentials.md). Responses are marked no-store. The owner is the caller's trusted scope: the
// product (no customer header) or the customer tenant named in x-customer-tenant-id.
@Controller('credentials')
export class CredentialsController {
  constructor(private readonly credentials: CredentialService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequireScopes('credentials:read')
  async list(@Ctx() ctx: RequestContext): Promise<{ credentials: CredentialResponse[] }> {
    return { credentials: (await this.credentials.list(ctx)).map(toResponse) };
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @RequireScopes('credentials:manage')
  async create(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(createCredentialSchema)) body: z.output<typeof createCredentialSchema>,
  ): Promise<CredentialResponse> {
    return toResponse(
      await this.credentials.create(ctx, {
        provider: body.provider,
        apiKey: body.apiKey,
        defaultModel: body.defaultModel ?? null,
      }),
    );
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @RequireScopes('credentials:read')
  async get(@Ctx() ctx: RequestContext, @Param('id') id: string): Promise<CredentialResponse> {
    return toResponse(await this.credentials.get(ctx, id));
  }

  @Post(':id/rotate')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RequireScopes('credentials:manage')
  async rotate(
    @Ctx() ctx: RequestContext,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(rotateCredentialSchema)) body: z.output<typeof rotateCredentialSchema>,
  ): Promise<CredentialResponse> {
    return toResponse(await this.credentials.rotate(ctx, id, body.apiKey));
  }

  @Post(':id/zero-retention-attestation')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RequireScopes('credentials:manage')
  async attestZeroRetention(
    @Ctx() ctx: RequestContext,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(attestSchema)) _body: z.output<typeof attestSchema>,
  ): Promise<CredentialResponse> {
    return toResponse(await this.credentials.attestZeroRetention(ctx, id));
  }

  @Delete(':id/zero-retention-attestation')
  @Header('Cache-Control', 'no-store')
  @RequireScopes('credentials:manage')
  async revokeZeroRetention(@Ctx() ctx: RequestContext, @Param('id') id: string): Promise<CredentialResponse> {
    return toResponse(await this.credentials.revokeZeroRetention(ctx, id));
  }

  @Post(':id/disable')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RequireScopes('credentials:manage')
  async disable(@Ctx() ctx: RequestContext, @Param('id') id: string): Promise<CredentialResponse> {
    return toResponse(await this.credentials.disable(ctx, id));
  }

  @Post(':id/enable')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RequireScopes('credentials:manage')
  async enable(@Ctx() ctx: RequestContext, @Param('id') id: string): Promise<CredentialResponse> {
    return toResponse(await this.credentials.enable(ctx, id));
  }

  @Delete(':id')
  @HttpCode(204)
  @RequireScopes('credentials:manage')
  async remove(@Ctx() ctx: RequestContext, @Param('id') id: string): Promise<void> {
    await this.credentials.delete(ctx, id);
  }
}
