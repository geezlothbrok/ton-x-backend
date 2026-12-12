import { randomBytes } from 'node:crypto';
import { PERMISSIONS, ROLE_TEMPLATES } from '../../src/access/permissions.js';
import { counterAt, totpAt } from '../../src/auth/totp.js';
import { EmailDeliveryService } from '../../src/email/email-delivery.service.js';
import { LogEmailSender } from '../../src/email/email.module.js';
import { createTestApp } from '../setup/app.js';
import { caller, createStaff, STAFF_PASSWORD, staffSignIn } from '../setup/clients.js';

const IP = '10.4.4.1';
const rightCode = (secret: Buffer) => totpAt(secret, counterAt(Date.now()));
const wrongCode = (secret: Buffer) =>
  String((Number(rightCode(secret)) + 1) % 1_000_000).padStart(6, '0');

/** Admin Team, invites, access changes and password resets (step 4). */
describe('admin team (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let email: LogEmailSender;
  let owner: Awaited<ReturnType<typeof createStaff>>;
  let asOwner: Awaited<ReturnType<typeof staffSignIn>>;
  const anon = () => caller(ctx.http, IP);
  const newEmail = () => `new.${randomBytes(4).toString('hex')}@tonx.test`;
  /** Sends the email outbox (D-100); this file runs alone, so no other copy takes it. */
  const sent = () => ctx.app.get(EmailDeliveryService).run();
  const linkToken = async (to: string) => {
    await sent();
    return /#token=([\w-]+)/.exec(email.lastEmailTo(to)?.text ?? '')?.[1] ?? '';
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    email = ctx.app.get(LogEmailSender);
    // Leave this file's owner as the only active person with full access.
    const others = await ctx.prisma.staff.findMany({ where: { status: 'active' } });
    const full = others.filter((s) => PERMISSIONS.every((p) => s.permissions.includes(p)));
    await ctx.prisma.staff.updateMany({
      where: { id: { in: full.map((s) => s.id) } },
      data: { status: 'off' },
    });
    owner = await createStaff(ctx, {
      permissions: PERMISSIONS,
      role: 'owner',
      name: 'Akosua Owner',
    });
    asOwner = await staffSignIn(ctx, IP, owner);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('lists the team for people with team.view only', async () => {
    const res = await asOwner.get('/admin/team').expect(200);
    expect(res.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: owner.id, status: 'active', role: 'owner' }),
      ]),
    );
    const d = await createStaff(ctx, { permissions: ['bookings.view'] });
    const asD = await staffSignIn(ctx, IP, d);
    await asD.get('/admin/team').expect(403);
  });

  it('invites someone: they set a password, add the authenticator app and are signed in', async () => {
    const to = newEmail();
    const invited = await asOwner
      .post('/admin/team/invites')
      .send({ fullName: 'Kojo Dispatcher', email: to.toUpperCase(), role: 'dispatcher' })
      .expect(201);
    expect(invited.body).toMatchObject({
      email: to,
      status: 'invited',
      role: 'dispatcher',
      permissions: ROLE_TEMPLATES.dispatcher,
      lastSeenAt: null,
    });
    const token = await linkToken(to);
    expect(email.lastEmailTo(to)?.text).toContain(`http://localhost:5173/invite#token=${token}`);
    // The outbox keeps no link once the email is sent.
    const outbox = await ctx.prisma.emailOutbox.findFirstOrThrow({
      where: { to, kind: 'staff_invite' },
    });
    expect(outbox).toMatchObject({ status: 'sent', textEnc: null });

    const check = await anon().post('/admin/auth/invite/check').send({ token }).expect(200);
    expect(check.body).toEqual({ fullName: 'Kojo Dispatcher', email: to });

    const short = await anon()
      .post('/admin/auth/invite/accept')
      .send({ token, password: 'short' })
      .expect(422);
    expect(short.body).toEqual({ code: 'PASSWORD_TOO_SHORT', least: 12 });
    const step1 = await anon()
      .post('/admin/auth/invite/accept')
      .send({ token, password: STAFF_PASSWORD })
      .expect(200);
    expect(step1.body.otpauthUri).toMatch(/^otpauth:\/\/totp\/TON%20X/);

    const row = await ctx.prisma.staff.findUniqueOrThrow({ where: { email: to } });
    const secret = ctx.crypto.decrypt(row.totpSecret!);
    await anon()
      .post('/admin/auth/invite/totp')
      .send({ ticket: step1.body.ticket, code: wrongCode(secret) })
      .expect(401);
    const done = await anon()
      .post('/admin/auth/invite/totp')
      .send({ ticket: step1.body.ticket, code: rightCode(secret) })
      .expect(200);
    expect(done.body).toMatchObject({ email: to, totp: true });
    const cookie = [done.headers['set-cookie']].flat().find((c) => c?.startsWith('tonx_admin='));
    await caller(ctx.http, IP, { Cookie: cookie!.split(';')[0] })
      .get('/admin/auth/me')
      .expect(200);

    const active = await ctx.prisma.staff.findUniqueOrThrow({ where: { email: to } });
    expect(active.status).toBe('active');
    await anon().post('/admin/auth/invite/check').send({ token }).expect(410);
  });

  it('refuses duplicate emails and missing details', async () => {
    const to = newEmail();
    await asOwner
      .post('/admin/team/invites')
      .send({ fullName: 'A B', email: to, role: 'support' })
      .expect(201);
    const dup = await asOwner
      .post('/admin/team/invites')
      .send({ fullName: 'A B', email: to, role: 'support' })
      .expect(409);
    expect(dup.body.code).toBe('EMAIL_TAKEN');
    const bad = await asOwner
      .post('/admin/team/invites')
      .send({ fullName: 'A B', email: 'not-an-email', role: 'support' })
      .expect(422);
    expect(bad.body.code).toBe('MISSING');
  });

  it('you can only give access you have yourself', async () => {
    const lead = await createStaff(ctx, {
      permissions: ['team.view', 'team.manage', 'bookings.view'],
    });
    const asLead = await staffSignIn(ctx, IP, lead);
    const res = await asLead
      .post('/admin/team/invites')
      .send({ fullName: 'Money Person', email: newEmail(), role: 'finance' })
      .expect(403);
    expect(res.body.code).toBe('BEYOND_OWN');
    const target = await createStaff(ctx, { permissions: ['bookings.view'] });
    await asLead
      .put(`/admin/team/${target.id}/permissions`)
      .send({ role: 'dispatcher', permissions: ['pricing.change'] })
      .expect(403);
  });

  it('access changes add the "see" permission and take effect on the next request', async () => {
    const d = await createStaff(ctx, { permissions: ['bookings.view'] });
    const asD = await staffSignIn(ctx, IP, d);
    await asD.get('/admin/team').expect(403);
    const res = await asOwner
      .put(`/admin/team/${d.id}/permissions`)
      .send({ role: 'dispatcher', permissions: ['bookings.view', 'team.manage', 'made.up'] })
      .expect(200);
    expect(res.body.permissions).toEqual(['bookings.view', 'team.view', 'team.manage']);
    await asD.get('/admin/team').expect(200);
  });

  it('nobody changes their own access, and someone active keeps full access', async () => {
    const own = await asOwner
      .put(`/admin/team/${owner.id}/permissions`)
      .send({ role: 'owner', permissions: [] })
      .expect(409);
    expect(own.body.code).toBe('OWN_ACCESS');
    const lead = await createStaff(ctx, { permissions: ['team.view', 'team.manage'] });
    const asLead = await staffSignIn(ctx, IP, lead);
    const last = await asLead
      .put(`/admin/team/${owner.id}/permissions`)
      .send({ role: 'dispatcher', permissions: ['bookings.view'] })
      .expect(409);
    expect(last.body.code).toBe('LAST_FULL_ACCESS');
    await asLead.post(`/admin/team/${owner.id}/turn-off`).expect(409);
  });

  it('turning an account off signs them out; turning it on lets them back in', async () => {
    const d = await createStaff(ctx, { permissions: ['bookings.view'] });
    const asD = await staffSignIn(ctx, IP, d);
    const off = await asOwner.post(`/admin/team/${d.id}/turn-off`).expect(200);
    expect(off.body.status).toBe('off');
    await asD.get('/admin/auth/me').expect(401);
    await asOwner.post(`/admin/team/${d.id}/turn-on`).expect(200);
    await staffSignIn(ctx, IP, d, 1);
  });

  it('turning off an invite cancels it; the link stops working', async () => {
    const to = newEmail();
    const inv = await asOwner
      .post('/admin/team/invites')
      .send({ fullName: 'Late Joiner', email: to, role: 'support' })
      .expect(201);
    const token = await linkToken(to);
    await asOwner.post(`/admin/team/${inv.body.id}/turn-off`).expect(200);
    await asOwner.get(`/admin/team/${inv.body.id}`).expect(404);
    await anon().post('/admin/auth/invite/check').send({ token }).expect(410);
  });

  it('forgot password: same answer for everyone; the link sets a new password and ends sessions', async () => {
    const s = await createStaff(ctx, { permissions: ['bookings.view'] });
    const asS = await staffSignIn(ctx, IP, s);
    const nobody = newEmail();
    await anon().post('/admin/auth/forgot').send({ email: nobody }).expect(200);
    await sent();
    expect(email.lastEmailTo(nobody)).toBeUndefined();

    await anon().post('/admin/auth/forgot').send({ email: s.email }).expect(200);
    const token = await linkToken(s.email);
    expect(email.lastEmailTo(s.email)?.text).toContain(`/reset#token=${token}`);
    const newPassword = 'a brand new password 7';
    await anon().post('/admin/auth/reset').send({ token, password: 'short' }).expect(422);
    await anon().post('/admin/auth/reset').send({ token, password: newPassword }).expect(200);
    await asS.get('/admin/auth/me').expect(401);
    await anon().post('/admin/auth/reset').send({ token, password: newPassword }).expect(410);
    await anon()
      .post('/admin/auth/login')
      .send({ email: s.email, password: STAFF_PASSWORD })
      .expect(401);
    await anon()
      .post('/admin/auth/login')
      .send({ email: s.email, password: newPassword })
      .expect(200);
  });
});
