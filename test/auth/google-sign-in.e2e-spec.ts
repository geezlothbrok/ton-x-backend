import type { PrismaService } from '../../src/database/prisma.service.js';
import type { LogSmsSender } from '../../src/sms/sms.module.js';
import { createTestApp } from '../setup/app.js';
import { caller } from '../setup/clients.js';
import { FakeGoogleKeys, googleToken, makeGoogleKey } from '../setup/google.js';
import { uniquePhone } from '../setup/prisma.js';

const IP = '10.7.1.1';

/**
 * "Continue with Google" for the customer and driver apps (D-043): the Google ID token only
 * links the Google account; the phone number is always checked with a code.
 */
describe('Google sign-in (e2e)', () => {
  const key = makeGoogleKey();
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let prisma: PrismaService;
  let sms: LogSmsSender;
  let anon: ReturnType<typeof caller>;

  beforeAll(async () => {
    ctx = await createTestApp({ googleKeys: new FakeGoogleKeys([key]) });
    ({ prisma, sms } = ctx);
    anon = caller(ctx.http, IP);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const codeFor = (phone: string) => /\d{6}/.exec(sms.lastMessageTo(phone) ?? '')?.[0] ?? '';
  const ageCodes = (phone: string) =>
    prisma.phoneCode.updateMany({
      where: { phone },
      data: { createdAt: new Date(Date.now() - 61_000) },
    });
  let subs = 0;
  const newSub = () => `10${Date.now()}${(subs += 1)}`;

  /** Code then verify, both with the Google token. Returns the verify answer. */
  async function signInWithGoogle(
    app: 'customer' | 'driver',
    phone: string,
    token: string,
    expected = 200,
  ) {
    await ageCodes(phone);
    await anon.post(`/auth/${app}/code`).send({ phone, socialTicket: token }).expect(200);
    return anon
      .post(`/auth/${app}/verify`)
      .send({ phone, code: codeFor(phone), socialTicket: token })
      .expect(expected);
  }

  describe('customer app', () => {
    it('links the Google account on verify and fills in a new customer’s name and email', async () => {
      const phone = uniquePhone();
      const sub = newSub();
      const token = googleToken(key, { sub, email: 'Ama.Owusu@Gmail.com', name: 'Ama Owusu' });
      const res = await signInWithGoogle('customer', phone, token);
      const body = res.body as { isNew: boolean; user: { id: string; fullName?: string } };

      // Still a new customer: the set-up screens come next, already filled in.
      expect(body.isNew).toBe(true);
      expect(body.user).toMatchObject({
        phone,
        fullName: 'Ama Owusu',
        email: 'ama.owusu@gmail.com',
      });
      const identity = await prisma.userIdentity.findUniqueOrThrow({
        where: { provider_subject: { provider: 'google', subject: sub } },
      });
      expect(identity).toMatchObject({ userId: body.user.id, email: 'ama.owusu@gmail.com' });
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'auth.google_linked', customerId: body.user.id },
      });
      expect(audit.resourceId).toBe(identity.id);
    });

    it('does not use an email Google has not verified', async () => {
      const phone = uniquePhone();
      const sub = newSub();
      const res = await signInWithGoogle(
        'customer',
        phone,
        googleToken(key, { sub, email: 'not-mine@gmail.com', email_verified: false }),
      );
      expect((res.body as { user: { email?: string } }).user.email).toBeUndefined();
      const identity = await prisma.userIdentity.findUniqueOrThrow({
        where: { provider_subject: { provider: 'google', subject: sub } },
      });
      expect(identity.email).toBeNull();
    });

    it('never replaces a name or email the customer already has', async () => {
      const phone = uniquePhone();
      await signInWithGoogle('customer', phone, googleToken(key, { sub: newSub() }));
      const user = await prisma.user.findUniqueOrThrow({ where: { phone } });
      await prisma.customerProfile.update({
        where: { userId: user.id },
        data: { fullName: 'Ama K. Owusu', email: 'ama@work.example' },
      });
      const res = await signInWithGoogle(
        'customer',
        phone,
        googleToken(key, { sub: newSub(), name: 'Someone Else', email: 'else@gmail.com' }),
      );
      expect(res.body).toMatchObject({
        isNew: false,
        user: { fullName: 'Ama K. Owusu', email: 'ama@work.example' },
      });
    });

    it('signing in again with the same Google account and number is fine', async () => {
      const phone = uniquePhone();
      const sub = newSub();
      const first = await signInWithGoogle('customer', phone, googleToken(key, { sub }));
      const again = await signInWithGoogle('customer', phone, googleToken(key, { sub }));
      expect((again.body as { user: { id: string } }).user.id).toBe(
        (first.body as { user: { id: string } }).user.id,
      );
      expect(await prisma.userIdentity.count({ where: { subject: sub } })).toBe(1);
    });

    it('refuses a Google account linked to someone else: SOCIAL_IN_USE, no account, no session', async () => {
      const sub = newSub();
      await signInWithGoogle('customer', uniquePhone(), googleToken(key, { sub }));

      const phone = uniquePhone();
      const res = await signInWithGoogle('customer', phone, googleToken(key, { sub }), 409);
      expect(res.body).toEqual({ code: 'SOCIAL_IN_USE' });
      // The whole sign-in was undone: the new number has no account and no session.
      expect(await prisma.user.findUnique({ where: { phone } })).toBeNull();
      const identity = await prisma.userIdentity.findUniqueOrThrow({
        where: { provider_subject: { provider: 'google', subject: sub } },
      });
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'auth.google_in_use', resourceId: identity.id },
      });
      expect(audit).toMatchObject({ outcome: 'denied', security: true });

      // The same number can still sign in with its code alone.
      await ageCodes(phone);
      await anon.post('/auth/customer/code').send({ phone }).expect(200);
      await anon
        .post('/auth/customer/verify')
        .send({ phone, code: codeFor(phone) })
        .expect(200);
    });

    it('refuses a token that is not accepted before any code is sent', async () => {
      const phone = uniquePhone();
      for (const token of [
        googleToken(key, { aud: 'another-app.apps.googleusercontent.com' }),
        googleToken(key, { iss: 'https://evil.example.com' }),
        googleToken(makeGoogleKey(key.kid)),
        'not-a-token',
      ]) {
        const res = await anon
          .post('/auth/customer/code')
          .send({ phone, socialTicket: token })
          .expect(400);
        expect(res.body).toEqual({ code: 'SOCIAL_FAILED' });
      }
      expect(await prisma.phoneCode.count({ where: { phone } })).toBe(0);
    });

    it('a refused token on verify leaves the code unused', async () => {
      const phone = uniquePhone();
      const good = googleToken(key, { sub: newSub() });
      await anon.post('/auth/customer/code').send({ phone, socialTicket: good }).expect(200);
      const now = Math.floor(Date.now() / 1000);
      const expired = googleToken(key, { iat: now - 7200, exp: now - 3600 });
      const res = await anon
        .post('/auth/customer/verify')
        .send({ phone, code: codeFor(phone), socialTicket: expired })
        .expect(400);
      expect(res.body.code).toBe('SOCIAL_FAILED');
      await anon
        .post('/auth/customer/verify')
        .send({ phone, code: codeFor(phone), socialTicket: good })
        .expect(200);
    });

    it('deleting the account erases the Google link, so it can be used again', async () => {
      const sub = newSub();
      const first = await signInWithGoogle('customer', uniquePhone(), googleToken(key, { sub }));
      const { tokens } = first.body as { tokens: { accessToken: string } };
      await caller(ctx.http, IP, { Authorization: `Bearer ${tokens.accessToken}` })
        .delete('/customers/me')
        .expect(200);
      expect(await prisma.userIdentity.count({ where: { subject: sub } })).toBe(0);

      await signInWithGoogle('customer', uniquePhone(), googleToken(key, { sub }));
      expect(await prisma.userIdentity.count({ where: { subject: sub } })).toBe(1);
    });
  });

  describe('driver app', () => {
    it('links the Google account on verify, without touching the driver’s name', async () => {
      const phone = uniquePhone();
      const sub = newSub();
      const res = await signInWithGoogle('driver', phone, googleToken(key, { sub }));
      const body = res.body as { user: { id: string; fullName?: string } };
      expect(body.user.fullName).toBeUndefined();
      const identity = await prisma.userIdentity.findUniqueOrThrow({
        where: { provider_subject: { provider: 'google', subject: sub } },
      });
      expect(identity.userId).toBe(body.user.id);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'auth.google_linked', driverId: body.user.id },
        }),
      ).toBe(1);
    });

    it('refuses a Google account linked to another driver: SOCIAL_IN_USE', async () => {
      const sub = newSub();
      await signInWithGoogle('driver', uniquePhone(), googleToken(key, { sub }));
      const phone = uniquePhone();
      const res = await signInWithGoogle('driver', phone, googleToken(key, { sub }), 409);
      expect(res.body).toEqual({ code: 'SOCIAL_IN_USE' });
      expect(await prisma.user.findUnique({ where: { phone } })).toBeNull();
      expect(await prisma.session.count({ where: { user: { phone } } })).toBe(0);
    });

    it('the same person’s Google account works in both apps', async () => {
      const phone = uniquePhone();
      const sub = newSub();
      const customer = await signInWithGoogle('customer', phone, googleToken(key, { sub }));
      const driver = await signInWithGoogle('driver', phone, googleToken(key, { sub }));
      expect((driver.body as { user: { id: string } }).user.id).toBe(
        (customer.body as { user: { id: string } }).user.id,
      );
    });
  });
});
