import {
  applyDecorators,
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiBearerAuth, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { apiError } from '../common/api-error.js';
import type { AppAuthContext, PhoneApp } from './auth.types.js';
import { TokensService } from './tokens.service.js';

const APPS_KEY = 'tonx:app-auth';
type AuthedRequest = Request & { appAuth?: AppAuthContext };

/**
 * Lets a request through only with a valid access token for one of `apps`, whose session
 * is still open (`TokensService.authenticate`).
 */
@Injectable()
export class AppAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokensService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const apps = this.reflector.getAllAndOverride<PhoneApp[]>(APPS_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const found = await this.tokens.authenticate(token, apps);
    if (!found) throw apiError(401, 'NOT_SIGNED_IN');
    const claims: AppAuthContext = {
      userId: found.userId,
      sessionId: found.sessionId,
      app: found.app,
    };
    req.appAuth = claims;
    return true;
  }
}

/** `@AppAuth('customer')` on a controller or method: a signed-in customer only. */
export const AppAuth = (...apps: PhoneApp[]) =>
  applyDecorators(
    SetMetadata(APPS_KEY, apps),
    UseGuards(AppAuthGuard),
    ApiBearerAuth(),
    ApiUnauthorizedResponse({ description: '`NOT_SIGNED_IN`' }),
  );

/** `@CurrentApp() auth: AppAuthContext` in a method behind @AppAuth. */
export const CurrentApp = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AppAuthContext => {
    const auth = ctx.switchToHttp().getRequest<AuthedRequest>().appAuth;
    if (!auth) throw apiError(401, 'NOT_SIGNED_IN');
    return auth;
  },
);
