import { randomUUID } from 'node:crypto';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/** Who is calling, for sessions and audit records. */
export interface ClientInfo {
  ip: string | null;
  /** The User-Agent, shortened. */
  device: string | null;
  requestId: string;
}

type RequestWithId = Request & { requestId?: string };

const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Gives every request an id (kept from X-Request-Id when it looks safe) and sends it back,
 * so a support ticket, a log line and an audit record can be matched up.
 */
export function requestIdMiddleware(req: RequestWithId, res: Response, next: NextFunction) {
  const incoming = req.header('x-request-id');
  req.requestId = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
}

export function clientInfoOf(req: Request): ClientInfo {
  const agent = req.header('user-agent');
  return {
    ip: req.ip ?? null,
    device: agent ? agent.slice(0, 200) : null,
    requestId: (req as RequestWithId).requestId ?? randomUUID(),
  };
}

/** `@Client() client: ClientInfo` in a controller method. */
export const Client = createParamDecorator((_: unknown, ctx: ExecutionContext) =>
  clientInfoOf(ctx.switchToHttp().getRequest<Request>()),
);
