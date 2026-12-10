import { Body, Controller, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBody, ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { CookieOptions, Response } from 'express';
import { z } from 'zod';
import { PERMISSIONS } from '../access/permissions.js';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import type { Env } from '../config/env.js';
import { CurrentStaff, STAFF_COOKIE, StaffAuth } from './staff-auth.guard.js';
import { StaffAuthService, type StaffWithSession } from './staff-auth.service.js';
import { StaffOnboardingService } from './staff-onboarding.service.js';

const loginBody = z.object({
  email: z.string().trim().max(254).pipe(z.email()),
  password: z.string().min(1).max(200),
});
const codeBody = z.object({
  ticket: z.string().min(20).max(100),
  code: z.string().regex(/^\d{6}$/, 'The code has 6 digits'),
});
const renameBody = z.object({ fullName: z.string().trim().min(2).max(80) });
const tokenBody = z.object({ token: z.string().min(20).max(100) });
const passwordBody = tokenBody.extend({ password: z.string().min(1).max(200) });
const forgotBody = z.object({ email: z.string().trim().max(254) });
const ok = z.object({ ok: z.literal(true) });
const adminUser = z.object({
  id: z.uuid(),
  fullName: z.string(),
  email: z.string(),
  role: z.enum(['owner', 'dispatcher', 'support', 'finance']),
  permissions: z.array(z.enum(PERMISSIONS)),
  totp: z.boolean(),
});

/** Staff sign-in for the admin dashboard (ALogin, ACode) and the signed-in profile. */
@ApiTags('admin auth')
@Controller({ path: 'admin/auth', version: '1' })
export class AdminAuthController {
  private readonly cookie: CookieOptions;

  constructor(
    private readonly auth: StaffAuthService,
    private readonly onboarding: StaffOnboardingService,
    config: ConfigService<Env, true>,
  ) {
    const secure =
      config.get('COOKIE_SECURE', { infer: true }) ??
      config.get('NODE_ENV', { infer: true }) === 'production';
    this.cookie = { httpOnly: true, secure, sameSite: 'strict', path: '/api' };
  }

  @Post('login')
  @HttpCode(200)
  @ApiOperation({ summary: 'Step 1: email and password; returns a 5-minute ticket for step 2' })
  @ApiBody({ schema: apiSchema(loginBody) })
  @Returns(z.object({ ticket: z.string() }))
  @ApiResponse({ status: 401, description: '`WRONG_LOGIN` (same answer for unknown emails)' })
  @ApiResponse({ status: 429, description: '`LOCKED` (15 minutes), `RATE_LIMITED`' })
  login(@Body(new ZodPipe(loginBody)) b: z.infer<typeof loginBody>, @Client() c: ClientInfo) {
    return this.auth.login(b.email, b.password, c);
  }

  @Post('totp')
  @HttpCode(200)
  @ApiOperation({ summary: 'Step 2: authenticator-app code; sets the session cookie' })
  @ApiBody({ schema: apiSchema(codeBody) })
  @Returns(adminUser)
  @ApiResponse({ status: 401, description: '`WRONG_CODE`, `TICKET_EXPIRED` (start again)' })
  async totp(
    @Body(new ZodPipe(codeBody)) b: z.infer<typeof codeBody>,
    @Client() c: ClientInfo,
    @Res({ passthrough: true }) res: Response,
  ): Promise<z.infer<typeof adminUser>> {
    const { user, cookieToken, expiresAt } = await this.auth.verifyCode(b.ticket, b.code, c);
    res.cookie(STAFF_COOKIE, cookieToken, { ...this.cookie, expires: expiresAt });
    return user;
  }

  @Get('me')
  @StaffAuth()
  @ApiOperation({ summary: 'The signed-in staff member and their permissions' })
  @Returns(adminUser)
  me(@CurrentStaff() auth: StaffWithSession): z.infer<typeof adminUser> {
    return this.auth.me(auth.staff);
  }

  @Patch('me')
  @StaffAuth()
  @ApiOperation({ summary: 'Change your own name' })
  @ApiBody({ schema: apiSchema(renameBody) })
  @Returns(adminUser)
  rename(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(renameBody)) b: z.infer<typeof renameBody>,
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof adminUser>> {
    return this.auth.rename(auth.staff, b.fullName, c);
  }

  @Post('logout')
  @HttpCode(200)
  @StaffAuth()
  @ApiOperation({ summary: 'Sign out and clear the cookie' })
  @Returns(okResult)
  async logout(
    @CurrentStaff() auth: StaffWithSession,
    @Client() c: ClientInfo,
    @Res({ passthrough: true }) res: Response,
  ): Promise<z.infer<typeof okResult>> {
    await this.auth.logout(auth, c);
    res.clearCookie(STAFF_COOKIE, this.cookie);
    return { ok: true as const };
  }

  @Post('invite/check')
  @HttpCode(200)
  @ApiOperation({ summary: 'Invite page: who the emailed link is for' })
  @ApiBody({ schema: apiSchema(tokenBody) })
  @Returns(z.object({ fullName: z.string(), email: z.string() }))
  @ApiResponse({ status: 410, description: '`INVITE_EXPIRED` (used, cancelled or over 7 days)' })
  checkInvite(@Body(new ZodPipe(tokenBody)) b: z.infer<typeof tokenBody>, @Client() c: ClientInfo) {
    return this.onboarding.checkInvite(b.token, c);
  }

  @Post('invite/accept')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Invite step 1: choose a password; returns the authenticator link and a ticket',
  })
  @ApiBody({ schema: apiSchema(passwordBody) })
  @ApiOkResponse({
    schema: apiSchema(z.object({ ticket: z.string(), otpauthUri: z.string(), key: z.string() })),
  })
  @ApiResponse({ status: 422, description: '`PASSWORD_TOO_SHORT {least}`, `PASSWORD_HAS_EMAIL`' })
  acceptInvite(
    @Body(new ZodPipe(passwordBody)) b: z.infer<typeof passwordBody>,
    @Client() c: ClientInfo,
  ) {
    return this.onboarding.acceptInvite(b.token, b.password, c);
  }

  @Post('invite/totp')
  @HttpCode(200)
  @ApiOperation({ summary: 'Invite step 2: one code from the authenticator app; signs in' })
  @ApiBody({ schema: apiSchema(codeBody) })
  @Returns(adminUser)
  @ApiResponse({ status: 401, description: '`WRONG_CODE`, `TICKET_EXPIRED`' })
  async confirmInvite(
    @Body(new ZodPipe(codeBody)) b: z.infer<typeof codeBody>,
    @Client() c: ClientInfo,
    @Res({ passthrough: true }) res: Response,
  ): Promise<z.infer<typeof adminUser>> {
    const { user, cookieToken, expiresAt } = await this.onboarding.confirmInvite(
      b.ticket,
      b.code,
      c,
    );
    res.cookie(STAFF_COOKIE, cookieToken, { ...this.cookie, expires: expiresAt });
    return user;
  }

  @Post('forgot')
  @HttpCode(200)
  @ApiOperation({ summary: 'Email a 1-hour reset link (same answer for every email)' })
  @ApiBody({ schema: apiSchema(forgotBody) })
  @Returns(ok)
  forgot(
    @Body(new ZodPipe(forgotBody)) b: z.infer<typeof forgotBody>,
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof ok>> {
    return this.onboarding.forgot(b.email, c);
  }

  @Post('reset')
  @HttpCode(200)
  @ApiOperation({ summary: 'Set a new password from the emailed link; ends every session' })
  @ApiBody({ schema: apiSchema(passwordBody) })
  @Returns(ok)
  @ApiResponse({ status: 410, description: '`RESET_EXPIRED`' })
  @ApiResponse({ status: 422, description: '`PASSWORD_TOO_SHORT {least}`, `PASSWORD_HAS_EMAIL`' })
  reset(
    @Body(new ZodPipe(passwordBody)) b: z.infer<typeof passwordBody>,
    @Client() c: ClientInfo,
  ): Promise<z.infer<typeof ok>> {
    return this.onboarding.reset(b.token, b.password, c);
  }
}
