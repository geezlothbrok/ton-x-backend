import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * The path as a pattern, never the raw address: the route Express matched when there is one
 * ("/api/v1/trips/:id/load-photos"), otherwise each part that could name a person, a trip or
 * a token (digits, ids, long or mixed parts) becomes ":x". The query string is never kept.
 */
export function pathPattern(
  req: Pick<Request, 'baseUrl' | 'path'> & { route?: { path?: unknown } },
) {
  const route = req.route?.path;
  if (typeof route === 'string') return `${req.baseUrl}${route}`;
  return `${req.baseUrl}${req.path}`
    .split('/')
    .map((part) => (part === '' || /^[a-z][a-z-]{0,30}$/.test(part) ? part : ':x'))
    .join('/');
}

/** One line per request: what, how it ended and how long it took. */
export function requestLine(
  method: string,
  path: string,
  status: number,
  ms: number,
  requestId: string | undefined,
) {
  return `${method} ${path} ${status} ${Math.round(ms)}ms${requestId ? ` id=${requestId}` : ''}`;
}

/** Paths too frequent to be worth a line (load balancer checks). */
const QUIET = /^\/(api\/)?health\b/;

/**
 * Logs every request when it ends (REQUEST_LOG=on): method, route pattern, status, time and
 * the request id that is also on the response and in audit records. No addresses, query
 * strings, bodies, phone numbers or tokens. Errors (5xx) are logged as errors.
 */
export function requestLogMiddleware() {
  const logger = new Logger('HTTP');
  return (req: Request & { requestId?: string }, res: Response, next: NextFunction) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const path = pathPattern(req);
      if (QUIET.test(path)) return;
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const line = requestLine(req.method, path, res.statusCode, ms, req.requestId);
      if (res.statusCode >= 500) logger.error(line);
      else logger.log(line);
    });
    next();
  };
}
