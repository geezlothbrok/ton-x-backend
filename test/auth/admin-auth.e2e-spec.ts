import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { StaffAuthService } from '../../src/admin-auth/staff-auth.service.js';
import { counterAt, newTotpSecret, totpAt } from '../../src/auth/totp.js';
import type { CryptoService } from '../../src/crypto/crypto.service.js';
import type { PrismaService } from '../../src/database/prisma.service.js';
import { createTestApp } from '../setup/app.js';
import { TEST_ENV } from '../setup/test-env.js';

const PASSWORD = 'test-only password 4 sign-in';
const ORIGIN = TEST_ENV.CORS_ORIGINS;

/** Staff sign-in for the admin dashboard (D-007, D-043). */
describe('staff sign-in (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let http: App;
  let prisma: PrismaService;
  let crypto: CryptoService;
  let passwordHash: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ({ http, prisma, crypto } = ctx);
    passwordHash = await StaffAuthService.hashPassword(PASSWORD);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function newStaff(over: { status?: 'active' | 'off' } = {}) {
    const secret = newTotpSecret();
    const staff = await prisma.staff.create({
      data: {
        email: `dispatch.${randomBytes(4).toString('hex')}@tonx.test`,
        fullName: 'Kojo Asante',
        role: 'dispatcher',
        permissions: ['bookings.view', 'bookings.assign', 'not.a.permission'],
        status: 'active',
        passwordHash,
        totpSecret: crypto.encrypt(secret),
        totpEnabledAt: new Date(),
      },
    });
    if (over.status) await prisma.staff.update({ where: { id: staff.id }, data: over });
    return { ...staff, secret };
  }

  const post = (url: string, body: object) =>
    request(http).post(`/api/v1/admin/auth${url}`).send(body);
  const code = (secret: Buffer, ahead = 0) => totpAt(secret, counterAt(Date.now()) + ahead);

  async function signIn(staff: { email: string; secret: Buffer }, ahead = 0) {
    const login = await post('/login', { email: staff.email, password: PASSWORD }).expect(200);
    const res = await post('/totp', { ticket: login.body.ticket, code: code(staff.secret, ahead) });
    expect(res.status).toBe(200);
    const cookie = [res.headers['set-cookie']].flat().find((c) => c?.startsWith('tonx_admin='));
    return { res, cookie: cookie!.split(';')[0] };
  }

  it('signs in with password and authenticator code, setting a safe cookie', async () => {
    const staff = await newStaff();
    const { res } = await signIn(staff);
    expect(res.body).toEqual({
      id: staff.id,
      fullName: 'Kojo Asante',
      email: staff.email,
      role: 'dispatcher',
      permissions: ['bookings.view', 'bookings.assign'],
      totp: true,
    });
    const cookie = [res.headers['set-cookie']].flat().join(';');
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api/);
    const record = await prisma.auditEvent.findFirst({
      where: { action: 'staff.signed_in', staffId: staff.id },
    });
    expect(record?.outcome).toBe('success');
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    const staff = await newStaff();
    const a = await post('/login', { email: staff.email, password: 'wrong' }).expect(401);
    const b = await post('/login', { email: 'nobody@tonx.test', password: 'wrong' }).expect(401);
    expect(a.body).toEqual({ code: 'WRONG_LOGIN' });
    expect(b.body).toEqual(a.body);
  });

  it('keeps the typed email out of the audit summary', async () => {
    const email = `ghost.${randomBytes(4).toString('hex')}@tonx.test`;
    await post('/login', { email, password: 'wrong' }).expect(401);
    const [record] = await prisma.$queryRaw<
      { reason: string; actor_name: string; changes: unknown }[]
    >`
      SELECT reason, actor_name, changes FROM audit_events
      WHERE action = 'staff.sign_in_failed' AND changes::text LIKE ${`%${email}%`}`;
    expect(record?.reason).not.toContain(email);
    expect(record?.actor_name).not.toContain(email);
    expect(record?.changes).toEqual([
      { field: 'email', label: 'Email typed', after: email, personal: true },
    ]);
  });

  it('locks an email for 15 minutes after 5 wrong passwords, even the right one after', async () => {
    const staff = await newStaff();
    for (let i = 0; i < 4; i++) {
      await post('/login', { email: staff.email, password: 'wrong' }).expect(401);
    }
    await post('/login', { email: staff.email, password: 'wrong' }).expect(429);
    const res = await post('/login', { email: staff.email, password: PASSWORD }).expect(429);
    expect(res.body).toEqual({ code: 'LOCKED' });
    const row = await prisma.staff.findUniqueOrThrow({ where: { id: staff.id } });
    expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
  });

  it('locks unknown emails the same way, so locks do not reveal who works here', async () => {
    const email = `nobody.${randomBytes(4).toString('hex')}@tonx.test`;
    for (let i = 0; i < 4; i++) await post('/login', { email, password: 'x' }).expect(401);
    await post('/login', { email, password: 'x' }).expect(429);
  });

  it('a wrong authenticator code is refused, and 5 end the ticket', async () => {
    const staff = await newStaff();
    const login = await post('/login', { email: staff.email, password: PASSWORD }).expect(200);
    const bad = String((Number(code(staff.secret)) + 1) % 1e6).padStart(6, '0');
    for (let i = 0; i < 4; i++) {
      const r = await post('/totp', { ticket: login.body.ticket, code: bad }).expect(401);
      expect(r.body.code).toBe('WRONG_CODE');
    }
    const last = await post('/totp', { ticket: login.body.ticket, code: bad }).expect(401);
    expect(last.body.code).toBe('TICKET_EXPIRED');
    await post('/totp', { ticket: login.body.ticket, code: code(staff.secret) }).expect(401);
  });

  it('refuses an authenticator code that was already used', async () => {
    const staff = await newStaff();
    await signIn(staff);
    const login = await post('/login', { email: staff.email, password: PASSWORD }).expect(200);
    const replay = await post('/totp', { ticket: login.body.ticket, code: code(staff.secret) });
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('WRONG_CODE');
  });

  it('turned-off staff cannot sign in', async () => {
    const staff = await newStaff({ status: 'off' });
    await post('/login', { email: staff.email, password: PASSWORD }).expect(401);
  });

  it('the cookie opens /me; changes need the dashboard origin', async () => {
    const staff = await newStaff();
    const { cookie } = await signIn(staff);
    await request(http).get('/api/v1/admin/auth/me').expect(401);
    const me = await request(http).get('/api/v1/admin/auth/me').set('Cookie', cookie).expect(200);
    expect(me.body.id).toBe(staff.id);

    const noOrigin = await request(http)
      .patch('/api/v1/admin/auth/me')
      .set('Cookie', cookie)
      .send({ fullName: 'Kojo A.' })
      .expect(403);
    expect(noOrigin.body.code).toBe('BAD_ORIGIN');
    await request(http)
      .patch('/api/v1/admin/auth/me')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .send({ fullName: 'Kojo A.' })
      .expect(403);
    const renamed = await request(http)
      .patch('/api/v1/admin/auth/me')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .send({ fullName: 'Kojo A.' })
      .expect(200);
    expect(renamed.body.fullName).toBe('Kojo A.');
  });

  it('signing out clears the cookie and ends the session', async () => {
    const staff = await newStaff();
    const { cookie } = await signIn(staff);
    const out = await request(http)
      .post('/api/v1/admin/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .expect(200);
    expect([out.headers['set-cookie']].flat().join(';')).toMatch(/tonx_admin=;/);
    await request(http).get('/api/v1/admin/auth/me').set('Cookie', cookie).expect(401);
  });

  it('a session ends after 30 idle minutes, or when the account is turned off', async () => {
    const idle = await newStaff();
    const a = await signIn(idle);
    await prisma.session.updateMany({
      where: { staffId: idle.id },
      data: { lastUsedAt: new Date(Date.now() - 31 * 60_000) },
    });
    await request(http).get('/api/v1/admin/auth/me').set('Cookie', a.cookie).expect(401);

    const off = await newStaff();
    const b = await signIn(off);
    await prisma.staff.update({ where: { id: off.id }, data: { status: 'off' } });
    await request(http).get('/api/v1/admin/auth/me').set('Cookie', b.cookie).expect(401);
    const session = await prisma.session.findFirstOrThrow({ where: { staffId: off.id } });
    expect(session.revokeReason).toBe('staff_off');
  });
});
