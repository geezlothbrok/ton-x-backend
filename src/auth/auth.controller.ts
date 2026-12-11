import { z } from 'zod';
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { AppAuth, CurrentApp } from './app-auth.guard.js';
import {
  customerVerifyResult,
  driverVerifyResult,
  errorBody,
  refreshBody,
  requestCodeBody,
  requestCodeResult,
  sessionTokens,
  verifyCodeBody,
  type RequestCodeBody,
  type VerifyCodeBody,
} from './auth.schemas.js';
import type { AppAuthContext } from './auth.types.js';
import { PhoneAuthService } from './phone-auth.service.js';
import { TokensService } from './tokens.service.js';

const codeErrors = [
  ApiResponse({
    status: 429,
    description:
      '`CODE_LOCKED {lockedUntil}`, `RESEND_TOO_SOON {retryAfterSec}`, `RATE_LIMITED {retryAfterSec}`',
    schema: apiSchema(errorBody),
  }),
  ApiResponse({
    status: 400,
    description:
      '`INVALID {fields}`, `SOCIAL_FAILED`: the Google token was not accepted, or Google sign-in is not set up',
  }),
];
const verifyErrors = [
  ...codeErrors,
  ApiResponse({ status: 401, description: '`CODE_WRONG {triesLeft}`' }),
  ApiResponse({ status: 410, description: '`CODE_EXPIRED`: ask for a new code' }),
  ApiResponse({
    status: 409,
    description:
      '`SOCIAL_IN_USE`: the Google account is already linked to another person; nobody is signed in',
  }),
];

function decorate(target: object, key: string, decorators: MethodDecorator[]) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)!;
  for (const d of decorators) d(target, key, descriptor);
}

/** Sign-in for the customer and driver apps (phone and text code), refresh and sign-out. */
@ApiTags('auth')
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly phone: PhoneAuthService,
    private readonly tokens: TokensService,
  ) {}

  @Post('customer/code')
  @HttpCode(200)
  @ApiOperation({ summary: 'Customer app: text a sign-in code' })
  @ApiBody({ schema: apiSchema(requestCodeBody) })
  @Returns(requestCodeResult)
  customerCode(
    @Body(new ZodPipe(requestCodeBody)) b: RequestCodeBody,
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof requestCodeResult>> {
    return this.phone.requestCode('customer', b.phone, b.socialTicket, c);
  }

  @Post('customer/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Customer app: check the code and sign in' })
  @ApiBody({ schema: apiSchema(verifyCodeBody) })
  @Returns(customerVerifyResult)
  async customerVerify(
    @Body(new ZodPipe(verifyCodeBody)) b: VerifyCodeBody,
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof customerVerifyResult>> {
    const { app: _app, ...result } = await this.phone.verifyCode(
      'customer',
      b.phone,
      b.code,
      b.socialTicket,
      c,
    );
    return result;
  }

  @Post('driver/code')
  @HttpCode(200)
  @ApiOperation({ summary: 'Driver app: text a sign-in code' })
  @ApiBody({ schema: apiSchema(requestCodeBody) })
  @Returns(requestCodeResult)
  driverCode(
    @Body(new ZodPipe(requestCodeBody)) b: RequestCodeBody,
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof requestCodeResult>> {
    return this.phone.requestCode('driver', b.phone, b.socialTicket, c);
  }

  @Post('driver/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Driver app: check the code and sign in' })
  @ApiBody({ schema: apiSchema(verifyCodeBody) })
  @Returns(driverVerifyResult)
  async driverVerify(
    @Body(new ZodPipe(verifyCodeBody)) b: VerifyCodeBody,
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof driverVerifyResult>> {
    const { app: _app, ...result } = await this.phone.verifyCode(
      'driver',
      b.phone,
      b.code,
      b.socialTicket,
      c,
    );
    return result;
  }

  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Swap a refresh token for new tokens',
    description:
      'Each refresh token works once. Send one refresh at a time: a used token sent again ends every session of that person (`401 SESSION_ENDED`).',
  })
  @ApiBody({ schema: apiSchema(refreshBody) })
  @Returns(sessionTokens)
  @ApiResponse({ status: 401, description: '`SESSION_ENDED`: sign in again' })
  refresh(
    @Body(new ZodPipe(refreshBody)) b: { refreshToken: string },
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof sessionTokens>> {
    return this.tokens.refresh(b.refreshToken, c);
  }

  @Post('logout')
  @HttpCode(200)
  @AppAuth('customer', 'driver')
  @ApiOperation({ summary: 'Sign out this device' })
  @Returns(okResult)
  async logout(
    @CurrentApp() auth: AppAuthContext,
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof okResult>> {
    await this.tokens.signOut(auth, c);
    return { ok: true as const };
  }
}

for (const key of ['customerCode', 'driverCode'])
  decorate(AuthController.prototype, key, codeErrors);
for (const key of ['customerVerify', 'driverVerify']) {
  decorate(AuthController.prototype, key, verifyErrors);
}
