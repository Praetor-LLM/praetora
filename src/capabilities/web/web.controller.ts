import { Body, Controller, HttpCode, Inject, Injectable, Post, Res } from '@nestjs/common';
import { type FastifyReply } from 'fastify';
import { z } from 'zod';
import { MODEL_ID_PATTERN, toHttpError } from '../../ai/index.js';
import { clientDisconnectSignal } from '../../common/http/client-disconnect.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { APP_CONFIG, type AppConfig } from '../../config/index.js';
import { SEARCH_FRESHNESS, SEARCH_PROVIDERS } from '../../gateway/index.js';
import { Ctx, type RequestContext, RequireScopes } from '../../platform-auth/index.js';
import { isFetchableUrl } from './address-policy.js';
import { normalizeDomain } from './domains.js';
import { WebService } from './web.service.js';

const domains = z
  .array(
    z.string().transform((value, ctx) => {
      const domain = normalizeDomain(value);
      if (domain !== undefined) return domain;
      ctx.addIssue({ code: 'custom', message: 'must be a domain name such as example.edu, without scheme or path' });
      return z.NEVER;
    }),
  )
  .max(20)
  .default([]);

const text = (max: number) => z.string().trim().min(1).max(max);

const searchFields = {
  includeDomains: domains,
  excludeDomains: domains,
  language: z
    .string()
    .regex(/^[a-z]{2}$/, 'must be an ISO 639-1 code such as en')
    .optional(),
  region: z
    .string()
    .regex(/^[A-Z]{2}$/, 'must be an ISO 3166-1 alpha-2 code such as GB')
    .optional(),
  freshness: z.enum(SEARCH_FRESHNESS).optional(),
  provider: z.enum(SEARCH_PROVIDERS).optional(),
};

const searchSchema = z.strictObject({
  query: text(400),
  maxResults: z.number().int().min(1).max(20).default(10),
  ...searchFields,
});

const fetchSchema = z.strictObject({
  urls: z
    .array(
      z
        .string()
        .max(2_048)
        .refine((value) => {
          const url = URL.parse(value);
          return url !== null && isFetchableUrl(url);
        }, 'must be an http or https URL on port 80 or 443, without credentials'),
    )
    .min(1),
  format: z.enum(['markdown', 'text']).default('markdown'),
  includeLinks: z.boolean().default(true),
  maxTextChars: z.number().int().min(1_000).max(500_000).default(100_000),
  timeoutMs: z.number().int().min(1_000).max(120_000).default(45_000),
});

const answerSchema = z
  .strictObject({
    question: text(2_000),
    searchQuery: text(400).optional(),
    maxSources: z.number().int().min(1).max(5).default(4),
    model: z.string().regex(MODEL_ID_PATTERN).optional(),
    ...searchFields,
  })
  .refine((b) => b.searchQuery !== undefined || b.question.length <= 400, {
    path: ['searchQuery'],
    message: 'is required when the question is longer than 400 characters',
  });

// The page limit is configuration, so it is checked here rather than in the static schema.
@Injectable()
export class FetchBodyPipe extends ZodValidationPipe<typeof fetchSchema> {
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super(
      fetchSchema.refine((b) => b.urls.length <= config.web.maxPages, {
        path: ['urls'],
        message: `must list at most ${config.web.maxPages} URLs`,
      }),
    );
  }
}

async function aiEdge<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: unknown) {
    throw toHttpError(err);
  }
}

// Web search, page fetching and cited answers (docs/web.md, ADR 0032).
@Controller('web')
export class WebController {
  constructor(private readonly web: WebService) {}

  @Post('search')
  @HttpCode(200)
  @RequireScopes('ai:invoke')
  search(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(searchSchema)) body: z.output<typeof searchSchema>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return aiEdge(() => this.web.search(ctx, body, clientDisconnectSignal(reply)));
  }

  @Post('fetch')
  @HttpCode(200)
  @RequireScopes('ai:invoke')
  fetch(
    @Ctx() ctx: RequestContext,
    @Body(FetchBodyPipe) body: z.output<typeof fetchSchema>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return aiEdge(() => this.web.fetch(ctx, body, clientDisconnectSignal(reply)));
  }

  @Post('answer')
  @HttpCode(200)
  @RequireScopes('ai:invoke')
  answer(
    @Ctx() ctx: RequestContext,
    @Body(new ZodValidationPipe(answerSchema)) body: z.output<typeof answerSchema>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return aiEdge(() => this.web.answer(ctx, body, clientDisconnectSignal(reply)));
  }
}
