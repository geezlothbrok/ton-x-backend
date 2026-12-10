import {
  applyDecorators,
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiCookieAuth, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { apiError } from '../common/api-error.js';
import { readCookie } from '../common/cookies.js';
import type { Env } from '../config/env.js';
import { StaffAuthService, type StaffWithSession } from './staff-auth.service.js';

export const STAFF_COOKIE = 'tonx_admin';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

type StaffRequest = Request & { staffAuth?: StaffWithSession };

/**
 * Lets a request through only with a valid staff session cookie. Requests that change
 * something must also come from an allowed origin (the dashboard), on top of the cookie's
 * SameSite=Strict, so another site cannot act with a signed-in person's cookie.
 */
@Injectable()
export class StaffAuthGuard implements CanActivate {
  private readonly origins: Set<string>;

  constructor(
    private readonly auth: StaffAuthService,
    config: ConfigService<Env, true>,
  ) {
    this.origins = new Set(config.get('CORS_ORIGINS', { infer: true }));
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<StaffRequest>();
    if (!SAFE_METHODS.has(req.method)) {
      const origin = req.header('origin');
      if (!origin || !this.origins.has(origin)) throw apiError(403, 'BAD_ORIGIN');
    }
    const token = readCookie(req.header('cookie'), STAFF_COOKIE);
    const found = token ? await this.auth.authenticate(token) : null;
    if (!found) throw apiError(401, 'NOT_SIGNED_IN');
    req.staffAuth = found;
    return true;
  }
}

/** `@StaffAuth()` on a controller or method: a signed-in, active staff member only. */
export const StaffAuth = () =>
  applyDecorators(
    UseGuards(StaffAuthGuard),
    ApiCookieAuth(STAFF_COOKIE),
    ApiUnauthorizedResponse({ description: '`NOT_SIGNED_IN`' }),
  );

/** `@CurrentStaff() auth: StaffWithSession` in a method behind @StaffAuth. */
export const CurrentStaff = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): StaffWithSession => {
    const auth = ctx.switchToHttp().getRequest<StaffRequest>().staffAuth;
    if (!auth) throw apiError(401, 'NOT_SIGNED_IN');
    return auth;
  },
);
