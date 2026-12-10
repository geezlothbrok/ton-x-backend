import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { StaffAuthService } from '../../src/admin-auth/staff-auth.service.js';
import { counterAt, newTotpSecret, totpAt } from '../../src/auth/totp.js';
import type { Permission } from '../../src/access/permissions.js';
import type { createTestApp } from './app.js';
import { uniquePhone } from './prisma.js';
import { TEST_ENV } from './test-env.js';

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/**
 * Requests as one caller. Each test file passes its own address (sent as X-Forwarded-For,
 * trusted from localhost in tests), so per-address rate limits do not spill between files.
 */
export function caller(http: App, ip: string, headers: Record<string, string> = {}) {
  const make = (method: Method) => (url: string) => {
    let r = request(http)[method](`/api/v1${url}`).set('X-Forwarded-For', ip);
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    return r;
  };
  return {
    get: make('get'),
    post: make('post'),
    put: make('put'),
    patch: make('patch'),
    delete: make('delete'),
  };
}

export interface SignedInUser {
  phone: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
  as: ReturnType<typeof caller>;
}

/** Signs a customer or driver in through the real endpoints. */
export async function phoneSignIn(
  ctx: Ctx,
  ip: string,
  app: 'customer' | 'driver',
  phone = uniquePhone(),
): Promise<SignedInUser> {
  const anon = caller(ctx.http, ip);
  await ctx.prisma.phoneCode.updateMany({
    where: { phone },
    data: { createdAt: new Date(Date.now() - 61_000) },
  });
  await anon.post(`/auth/${app}/code`).send({ phone }).expect(200);
  const code = /\d{6}/.exec(ctx.sms.lastMessageTo(phone) ?? '')?.[0];
  const res = await anon.post(`/auth/${app}/verify`).send({ phone, code }).expect(200);
  const body = res.body as {
    tokens: { accessToken: string; refreshToken: string };
    user: { id: string };
  };
  return {
    phone,
    userId: body.user.id,
    ...body.tokens,
    as: caller(ctx.http, ip, { Authorization: `Bearer ${body.tokens.accessToken}` }),
  };
}

export const STAFF_PASSWORD = 'test-only staff password 42';
let passwordHash: Promise<string> | undefined;

/** An active staff member with a password and an authenticator app. */
export async function createStaff(
  ctx: Ctx,
  opts: {
    permissions: readonly Permission[];
    role?: 'owner' | 'dispatcher' | 'support' | 'finance';
    name?: string;
  },
) {
  passwordHash ??= StaffAuthService.hashPassword(STAFF_PASSWORD);
  const secret = newTotpSecret();
  const staff = await ctx.prisma.staff.create({
    data: {
      email: `staff.${randomBytes(5).toString('hex')}@tonx.test`,
      fullName: opts.name ?? 'Test Staff',
      role: opts.role ?? 'dispatcher',
      permissions: [...opts.permissions],
      status: 'active',
      passwordHash: await passwordHash,
      totpSecret: ctx.crypto.encrypt(secret),
      totpEnabledAt: new Date(),
    },
  });
  return { ...staff, secret };
}

export const totpNow = (secret: Buffer, ahead = 0) => totpAt(secret, counterAt(Date.now()) + ahead);

/** Signs staff in; returns a caller with the session cookie and the dashboard's origin. */
export async function staffSignIn(
  ctx: Ctx,
  ip: string,
  staff: { email: string; secret: Buffer },
  ahead = 0,
) {
  const anon = caller(ctx.http, ip);
  const login = await anon
    .post('/admin/auth/login')
    .send({ email: staff.email, password: STAFF_PASSWORD })
    .expect(200);
  const res = await anon
    .post('/admin/auth/totp')
    .send({ ticket: login.body.ticket, code: totpNow(staff.secret, ahead) })
    .expect(200);
  const cookie = [res.headers['set-cookie']]
    .flat()
    .find((c) => c?.startsWith('tonx_admin='))!
    .split(';')[0];
  return {
    ...caller(ctx.http, ip, { Cookie: cookie, Origin: TEST_ENV.CORS_ORIGINS }),
    /** `tonx_admin=…`, for connections made outside supertest (the live channel). */
    cookie,
  };
}
