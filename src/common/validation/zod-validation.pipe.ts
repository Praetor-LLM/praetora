import { BadRequestException, type PipeTransform } from '@nestjs/common';
import { type z } from 'zod';
import { type ApiErrorPayload } from '../http/api-error.js';

// Validates and parses a request part (body, query, params) against a Zod schema.
// Usage: `@Body(new ZodValidationPipe(createThingSchema)) body: CreateThing`.
// Error details carry field paths and messages only, never the submitted values.
export class ZodValidationPipe<TSchema extends z.ZodType> implements PipeTransform<unknown, z.output<TSchema>> {
  constructor(private readonly schema: TSchema) {}

  transform(value: unknown): z.output<TSchema> {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    const payload: ApiErrorPayload = {
      code: 'validation_failed',
      message: 'Request validation failed',
      details: result.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    };
    throw new BadRequestException(payload);
  }
}
