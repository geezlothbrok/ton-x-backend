import request from 'supertest';
import type { App } from 'supertest/types.js';
import { TokensService } from '../../src/auth/tokens.service.js';
import { CryptoService } from '../../src/crypto/crypto.service.js';
import type { PrismaService } from '../../src/database/prisma.service.js';
import type { LogSmsSender } from '../../src/sms/sms.module.js';
import { createTestApp } from '../setup/app.js';
import { uniquePhone } from '../setup/prisma.js';

/** Customer and driver sign-in with a text code (D-041, D-043). */
describe('phone sign-in (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let http: App;
  let prisma: PrismaService;
  let sms: LogSmsSender;

  beforeAll(async () => {
    ctx = await createTestApp();
    ({ http, prisma, sms } = ctx);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const post = (url: string, body: object, token?: string) => {
    const r = request(http).post(`/api/v1${url}`).send(body);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  const codeFor = (phone: string) => /\d{6}/.exec(sms.lastMessageTo(phone) ?? '')?.[0] ?? '';
  /** Lets a test ask for another code without waiting 60 seconds. */
  const ageCodes = (phone: string) =>
    prisma.phoneCode.updateMany({
      where: { phone },
      data: { createdAt: new Date(Date.now() - 61_000) },
    });
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

  interface Verified {
    tokens: { accessToken: string; refreshToken: string };
    user: { id: string; phone: string; fullName?: string };
    isNew?: boolean;
  }

  async function signIn(app: 'customer' | 'driver', phone = uniquePhone()) {
    await post(`/auth/${app}/code`, { phone }).expect(200);
    const res = await post(`/auth/${app}/verify`, { phone, code: codeFor(phone) }).expect(200);
    const body = res.body as Verified;
    return { phone, tokens: body.tokens, body };
  }

  it('texts a 6-digit code and stores only its hash', async () => {
    const phone = uniquePhone();
    const res = await post('/auth/customer/code', { phone }).expect(200);
    expect(res.body).toEqual({ resendAfterSec: 60 });
    const code = codeFor(phone);
    expect(code).toMatch(/^\d{6}$/);
    const row = await prisma.phoneCode.findFirstOrThrow({ where: { phone } });
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.codeHash).not.toContain(code);
  });

  it('refuses a new code within 60 seconds', async () => {
    const phone = uniquePhone();
    await post('/auth/customer/code', { phone }).expect(200);
    const res = await post('/auth/customer/code', { phone }).expect(429);
    expect(res.body.code).toBe('RESEND_TOO_SOON');
    expect(res.body.retryAfterSec).toBeGreaterThan(50);
  });

  it('refuses numbers that are not Ghanaian E.164', async () => {
    const res = await post('/auth/customer/code', { phone: '0245550142' }).expect(400);
    expect(res.body).toMatchObject({ code: 'INVALID', fields: [{ path: 'phone' }] });
  });

  it('refuses a social ticket that is not a Google token it can check', async () => {
    const res = await post('/auth/customer/code', { phone: uniquePhone(), socialTicket: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SOCIAL_FAILED');
  });

  it('signs a new customer in, with tokens and the set-up flag', async () => {
    const { phone, body } = await signIn('customer');
    expect(body.isNew).toBe(true);
    expect(body.user).toEqual({ id: expect.any(String), phone });
    expect(body.tokens.accessToken.split('.')).toHaveLength(3);
    const stored = await prisma.refreshToken.findFirstOrThrow({
      where: { session: { userId: body.user.id } },
    });
    expect(stored.tokenHash).not.toBe(body.tokens.refreshToken);
    const audit = await prisma.auditEvent.findFirst({
      where: { action: 'auth.signed_in', customerId: body.user.id },
    });
    expect(audit?.outcome).toBe('success');
  });

  it('an existing customer with a name is not new', async () => {
    const first = await signIn('customer');
    await prisma.customerProfile.update({
      where: { userId: first.body.user.id },
      data: { fullName: 'Ama Owusu' },
    });
    await ageCodes(first.phone);
    const again = await signIn('customer', first.phone);
    expect(again.body.isNew).toBe(false);
    expect(again.body.user).toMatchObject({ id: first.body.user.id, fullName: 'Ama Owusu' });
  });

  it('a code works once', async () => {
    const phone = uniquePhone();
    await post('/auth/customer/code', { phone }).expect(200);
    const code = codeFor(phone);
    await post('/auth/customer/verify', { phone, code }).expect(200);
    const res = await post('/auth/customer/verify', { phone, code }).expect(410);
    expect(res.body.code).toBe('CODE_EXPIRED');
  });

  it('an expired code is refused', async () => {
    const phone = uniquePhone();
    await post('/auth/customer/code', { phone }).expect(200);
    await prisma.phoneCode.updateMany({ where: { phone }, data: { expiresAt: new Date() } });
    const res = await post('/auth/customer/verify', { phone, code: codeFor(phone) }).expect(410);
    expect(res.body.code).toBe('CODE_EXPIRED');
  });

  it('counts down wrong tries, then locks the number for 15 minutes', async () => {
    const phone = uniquePhone();
    await post('/auth/customer/code', { phone }).expect(200);
    const bad = wrong(codeFor(phone));
    for (const left of [4, 3, 2, 1]) {
      const res = await post('/auth/customer/verify', { phone, code: bad }).expect(401);
      expect(res.body).toEqual({ code: 'CODE_WRONG', triesLeft: left });
    }
    const locked = await post('/auth/customer/verify', { phone, code: bad }).expect(429);
    expect(locked.body.code).toBe('CODE_LOCKED');
    const minutes = (new Date(locked.body.lockedUntil).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);
    // Even the right code, or a new one, is refused while locked.
    await post('/auth/customer/verify', { phone, code: codeFor(phone) }).expect(429);
    await ageCodes(phone);
    await post('/auth/customer/code', { phone }).expect(429);
    const record = await prisma.auditEvent.findFirst({
      where: { action: 'auth.code_locked', resourceId: phone },
    });
    expect(record?.security).toBe(true);
  });

  it('the same number signs in to the driver app as the same person', async () => {
    const customer = await signIn('customer');
    await ageCodes(customer.phone);
    const driver = await signIn('driver', customer.phone);
    expect(driver.body.user).toEqual({
      id: customer.body.user.id,
      phone: customer.phone,
      approval: 'registering',
      welcomed: false,
    });
    expect(driver.body.isNew).toBeUndefined();
  });

  it('a customer token does not open driver-only access', async () => {
    const { tokens } = await signIn('customer');
    const t = ctx.app.get(TokensService);
    await expect(t.verifyAccess(tokens.accessToken, ['driver'])).resolves.toBeNull();
    await expect(t.verifyAccess(tokens.accessToken, ['customer'])).resolves.not.toBeNull();
  });

  it('refresh replaces both tokens', async () => {
    const { tokens } = await signIn('driver');
    const res = await post('/auth/refresh', { refreshToken: tokens.refreshToken }).expect(200);
    expect(res.body.refreshToken).not.toBe(tokens.refreshToken);
    await post('/auth/logout', {}, res.body.accessToken).expect(200);
  });

  it('a used refresh token sent again after its replacement was used signs the person out everywhere', async () => {
    const phone = uniquePhone();
    const phoneA = await signIn('customer', phone);
    await ageCodes(phone);
    const phoneB = await signIn('driver', phone);
    const swapped = await post('/auth/refresh', { refreshToken: phoneA.tokens.refreshToken });
    expect(swapped.status).toBe(200);
    // The phone goes on with the new token…
    const next = await post('/auth/refresh', { refreshToken: swapped.body.refreshToken });
    expect(next.status).toBe(200);

    // …so the old one coming back is a copy, even within the grace time.
    const replay = await post('/auth/refresh', { refreshToken: phoneA.tokens.refreshToken });
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('SESSION_ENDED');

    // Every device of this person is signed out: the new tokens and the other app's too.
    await post('/auth/refresh', { refreshToken: next.body.refreshToken }).expect(401);
    await post('/auth/logout', {}, phoneB.tokens.accessToken).expect(401);
    const record = await prisma.auditEvent.findFirst({
      where: { action: 'auth.refresh_reused', customerId: phoneA.body.user.id },
    });
    expect(record).toMatchObject({ security: true, outcome: 'denied' });
  });

  it('a refresh whose answer was lost can be sent again within 30 s (D-054)', async () => {
    const { body, tokens } = await signIn('customer');
    // The server swaps the token, but the phone never gets the answer.
    const lost = await post('/auth/refresh', { refreshToken: tokens.refreshToken }).expect(200);

    const retry = await post('/auth/refresh', { refreshToken: tokens.refreshToken });
    expect(retry.status).toBe(200);
    expect(retry.body.refreshToken).not.toBe(lost.body.refreshToken);
    const record = await prisma.auditEvent.findFirst({
      where: { action: 'auth.refresh_retried', customerId: body.user.id },
    });
    expect(record).toMatchObject({ outcome: 'success' });

    // The phone carries on with the retried tokens.
    const later = await post('/auth/refresh', { refreshToken: retry.body.refreshToken });
    expect(later.status).toBe(200);
    // The answer that was lost can no longer be used: it counts as a copy.
    await post('/auth/refresh', { refreshToken: lost.body.refreshToken }).expect(401);
    await post('/auth/refresh', { refreshToken: later.body.refreshToken }).expect(401);
  });

  it('a used refresh token sent again after 30 s signs the person out', async () => {
    const { tokens } = await signIn('customer');
    const swapped = await post('/auth/refresh', { refreshToken: tokens.refreshToken }).expect(200);
    const hash = ctx.app.get(CryptoService).hash('refresh', tokens.refreshToken);
    await prisma.refreshToken.update({
      where: { tokenHash: hash },
      data: { usedAt: new Date(Date.now() - 31_000) },
    });
    await post('/auth/refresh', { refreshToken: tokens.refreshToken }).expect(401);
    await post('/auth/refresh', { refreshToken: swapped.body.refreshToken }).expect(401);
  });

  it('two refreshes with the same token at once leave one usable token at most', async () => {
    const { tokens } = await signIn('customer');
    const [a, b] = await Promise.all([
      post('/auth/refresh', { refreshToken: tokens.refreshToken }),
      post('/auth/refresh', { refreshToken: tokens.refreshToken }),
    ]);
    expect([a.status, b.status]).toContain(200);
    const winner = a.status === 200 ? a : b;
    const first = await prisma.refreshToken.findUniqueOrThrow({
      where: { tokenHash: ctx.app.get(CryptoService).hash('refresh', tokens.refreshToken) },
      include: { session: { include: { refreshTokens: true } } },
    });
    const session = first.session;
    if (a.status === 200 && b.status === 200) {
      // The second was taken as the phone trying again: the first answer is spent.
      expect(session.revokedAt).toBeNull();
      expect(session.refreshTokens.filter((t) => !t.usedAt)).toHaveLength(1);
    } else {
      await post('/auth/refresh', { refreshToken: winner.body.refreshToken }).expect(401);
    }
  });

  it('signing out ends the session at once', async () => {
    const { tokens } = await signIn('customer');
    await post('/auth/logout', {}, tokens.accessToken).expect(200);
    const res = await post('/auth/logout', {}, tokens.accessToken).expect(401);
    expect(res.body.code).toBe('NOT_SIGNED_IN');
    await post('/auth/refresh', { refreshToken: tokens.refreshToken }).expect(401);
  });

  it('refuses requests without a valid token', async () => {
    await post('/auth/logout', {}).expect(401);
    await post('/auth/logout', {}, 'not.a.token').expect(401);
  });
});
