import { ApiResponse, type ApiOkResponse } from '@nestjs/swagger';
import { z } from 'zod';

/** Swagger's schema type (not exported by the package under its own name). */
type SchemaObject = NonNullable<
  Extract<NonNullable<Parameters<typeof ApiOkResponse>[0]>, { schema?: unknown }>['schema']
>;

function toSchema(schema: z.ZodType, io: 'input' | 'output'): SchemaObject {
  const { $schema: _drop, ...json } = z.toJSONSchema(schema, {
    io,
    unrepresentable: 'any',
    // Nest writes OpenAPI 3.0, where "can be empty" is `nullable: true`, not a null type.
    target: 'openapi-3.0',
  }) as Record<string, unknown>;
  return json;
}

/** A request body's zod schema as an OpenAPI schema (described once for validation and docs). */
export function apiSchema(schema: z.ZodType): SchemaObject {
  return toSchema(schema, 'input');
}

/** A response's zod schema as an OpenAPI schema: fields with defaults are always present. */
export function apiResponse(schema: z.ZodType): SchemaObject {
  return toSchema(schema, 'output');
}

/**
 * Documents the success answer of a route. Pair it with the handler's return type
 * `Promise<z.infer<typeof schema>>`, so the compiler refuses an answer the docs do not show.
 */
export const Returns = (schema: z.ZodType, status = 200) =>
  ApiResponse({ status, schema: apiResponse(schema) });

export const okResult = z.object({ ok: z.literal(true) });
