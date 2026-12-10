import { type PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { apiError } from './api-error.js';

/**
 * Validates and cleans a request body with a zod schema:
 * `@Body(new ZodPipe(schema)) body: z.infer<typeof schema>`. Unknown fields are dropped.
 * A bad body gets `400 { code: 'INVALID', fields: [{ path, message }] }`.
 */
export class ZodPipe<S extends z.ZodType> implements PipeTransform<unknown, z.infer<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.infer<S> {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    throw apiError(400, 'INVALID', {
      fields: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
}
