import { caller } from '../setup/clients.js';
import { FakeGoogleKeys, googleToken, makeGoogleKey } from '../setup/google.js';
import { uniquePhone } from '../setup/prisma.js';

const IP = '10.7.2.1';

// This file runs with GOOGLE_CLIENT_IDS empty. The environment is read when the app module
// is first imported, so it is changed here and the app is imported afterwards (each test
// file has its own modules).
process.env.GOOGLE_CLIENT_IDS = '';

/** Without GOOGLE_CLIENT_IDS, Google sign-in answers SOCIAL_FAILED, as before (D-043). */
describe('Google sign-in when it is not set up (e2e)', () => {
  const key = makeGoogleKey();
  let ctx: Awaited<ReturnType<typeof import('../setup/app.js').createTestApp>>;
  let anon: ReturnType<typeof caller>;

  beforeAll(async () => {
    const { createTestApp } = await import('../setup/app.js');
    ctx = await createTestApp({ googleKeys: new FakeGoogleKeys([key]) });
    anon = caller(ctx.http, IP);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  for (const app of ['customer', 'driver'] as const) {
    it(`${app} app: a well-signed Google token is refused on code and verify`, async () => {
      const phone = uniquePhone();
      const token = googleToken(key);
      const code = await anon.post(`/auth/${app}/code`).send({ phone, socialTicket: token });
      expect(code.status).toBe(400);
      expect(code.body).toEqual({ code: 'SOCIAL_FAILED' });

      // A code asked for without Google, then verified with the token: still refused.
      await anon.post(`/auth/${app}/code`).send({ phone }).expect(200);
      const text = ctx.sms.lastMessageTo(phone) ?? '';
      const verify = await anon
        .post(`/auth/${app}/verify`)
        .send({ phone, code: /\d{6}/.exec(text)?.[0], socialTicket: token });
      expect(verify.status).toBe(400);
      expect(verify.body).toEqual({ code: 'SOCIAL_FAILED' });
      expect(await ctx.prisma.user.findUnique({ where: { phone } })).toBeNull();
    });
  }
});
