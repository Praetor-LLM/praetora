import { describe, it, expect } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from './zod-validation.pipe.js';

const schema = z.strictObject({ name: z.string().min(1), count: z.number().int().positive() });

describe('ZodValidationPipe', () => {
  const pipe = new ZodValidationPipe(schema);

  it('returns parsed data for valid input', () => {
    expect(pipe.transform({ name: 'a', count: 2 })).toEqual({ name: 'a', count: 2 });
  });

  it('throws a validation_failed error with paths and no submitted values', () => {
    const secretLooking = 'sk-test-fake-0000';
    let error: unknown;
    try {
      pipe.transform({ name: '', count: secretLooking, extra: secretLooking });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(BadRequestException);
    const response = (error as BadRequestException).getResponse() as {
      code: string;
      details: { path: string; message: string }[];
    };
    expect(response.code).toBe('validation_failed');
    expect(response.details.map((d) => d.path).sort()).toEqual(['', 'count', 'name']);
    expect(JSON.stringify(response)).not.toContain(secretLooking);
  });
});
