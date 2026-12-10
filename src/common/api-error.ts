import { HttpException } from '@nestjs/common';

/**
 * Errors the apps react to: `{ code: 'CODE_WRONG', triesLeft: 2 }` and the like. The body
 * holds a stable code and only the details a screen needs; never internals.
 */
export function apiError(status: number, code: string, extra: Record<string, unknown> = {}) {
  return new HttpException({ code, ...extra }, status);
}
