import type { ApiOkResponse } from '@nestjs/swagger';
import { z } from 'zod';

/** Swagger's schema type (not exported by the package under its own name). */
type SchemaObject = NonNullable<
  Extract<NonNullable<Parameters<typeof ApiOkResponse>[0]>, { schema?: unknown }>['schema']
>;

/** A zod schema as an OpenAPI schema, so a body is described once for validation and docs. */
export function apiSchema(schema: z.ZodType): SchemaObject {
  const { $schema: _drop, ...json } = z.toJSONSchema(schema, { io: 'input' }) as Record<
    string,
    unknown
  >;
  return json;
}
