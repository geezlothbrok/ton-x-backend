import { randomBytes } from 'node:crypto';
import { PERMISSIONS } from '../../src/access/permissions.js';
import { createTestApp } from '../setup/app.js';
import { caller, createStaff, phoneSignIn, staffSignIn } from '../setup/clients.js';
import { fakeJpeg } from '../setup/drivers.js';
import { uniquePhone } from '../setup/prisma.js';

const IP = '10.4.9.1';

type Admin = Awaited<ReturnType<typeof staffSignIn>>;
type Row = {
  id: string;
  action: string;
  summary: string;
  security: boolean;
  actor: { id: string };
};

/** Reading the audit log from the dashboard (step 7, D-035, D-047). */
describe('admin audit log (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  /** audit.view only. */
  let reader: Admin;
  let readerId: string;
  /** audit.view + audit.view_security, without personal details. */
  let guard: Admin;
  /**
   * Every permission but one it never uses, so it never counts as "full access" for the
   * team test running at the same time (LAST_FULL_ACCESS).
   */
  let owner: Admin;
  let ownerId: string;
  /** No audit permission at all. */
  let outsider: Admin;
  let outsiderId: string;
  /** A unique word, so searches only find this file's records. */
  const tag = randomBytes(4).toString('hex');

  beforeAll(async () => {
    ctx = await createTestApp();
    const r = await createStaff(ctx, { permissions: ['audit.view'], name: `Reader ${tag}` });
    readerId = r.id;
    reader = await staffSignIn(ctx, IP, r);
    guard = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['audit.view', 'audit.view_security'] }),
    );
    const o = await createStaff(ctx, {
      permissions: PERMISSIONS.filter((p) => p !== 'pricing.change'),
      role: 'owner',
      name: `=Owner ${tag}`,
    });
    ownerId = o.id;
    owner = await staffSignIn(ctx, IP, o);
    const x = await createStaff(ctx, { permissions: ['team.view'] });
    outsiderId = x.id;
    outsider = await staffSignIn(ctx, IP, x);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const today = () => new Date().toISOString().slice(0, 10);

  it('needs audit.view on every route, and records the refusal', async () => {
    for (const url of ['/admin/audit', '/admin/audit/events', '/admin/audit/events.csv']) {
      await outsider.get(url).expect(403, { code: 'NOT_ALLOWED' });
    }
    const refused = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'access.denied', actorId: outsiderId },
    });
    expect(refused).toMatchObject({ security: true, outcome: 'denied' });
    await caller(ctx.http, IP).get('/admin/audit/events').expect(401);
  });

  it('lists records newest first in plain words, with filters and search', async () => {
    const res = await reader
      .get(`/admin/audit/events?actor=admin&q=${encodeURIComponent(`Reader ${tag}`)}`)
      .expect(200);
    const rows = res.body.rows as Row[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({
      action: 'staff.signed_in',
      summary: 'Logged in to the dashboard',
      actor: { id: readerId, type: 'admin', name: `Reader ${tag}` },
    });
    const none = await reader
      .get(`/admin/audit/events?actor=customer&q=${encodeURIComponent(`Reader ${tag}`)}`)
      .expect(200);
    expect(none.body.total).toBe(0);
    await reader.get('/admin/audit/events?from=2026-02-01&to=2026-01-01').expect(400);
  });

  it('hides security records and personal values from staff who may not see them', async () => {
    const phone = uniquePhone();
    const anon = caller(ctx.http, IP);
    await anon.post('/auth/customer/code').send({ phone }).expect(200);
    await anon.post('/auth/customer/verify').send({ phone, code: '000000' }).expect(401);
    const wrong = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'auth.code_wrong', resourceId: phone },
    });

    // audit.view only: the record is left out and counted.
    const plain = await reader.get(`/admin/audit/events?category=authentication`).expect(200);
    expect((plain.body.rows as Row[]).some((r) => r.id === wrong.id)).toBe(false);
    expect(plain.body.securityHidden).toBeGreaterThan(0);
    await reader.get(`/admin/audit/events/${wrong.id}`).expect(403, { code: 'SECURITY_HIDDEN' });
    // ...and cannot find it by the phone number.
    const byPhone = await guard
      .get(`/admin/audit/events?q=${encodeURIComponent(phone)}`)
      .expect(200);
    expect(byPhone.body.total).toBe(0);

    // Security, without personal details: the phone stays hidden.
    const seen = await guard.get(`/admin/audit/events/${wrong.id}`).expect(200);
    expect(seen.body).toMatchObject({
      summary: 'Typed a wrong sign-in code',
      resource: { id: 'Hidden' },
      changes: [{ label: 'Phone number', before: null, after: null, hidden: true }],
      networkHidden: true,
      chainOk: true,
    });
    expect(JSON.stringify(seen.body)).not.toContain(phone);

    // With audit.view_sensitive: shown, and the viewing is recorded once in 10 minutes.
    const full = await owner.get(`/admin/audit/events/${wrong.id}`).expect(200);
    expect(full.body.changes[0]).toMatchObject({ after: phone, personal: true });
    expect(full.body.network).toEqual({ ip: IP, device: expect.any(String) });
    await owner.get(`/admin/audit/events/${wrong.id}`).expect(200);
    const viewed = await ctx.prisma.auditEvent.count({
      where: { action: 'audit.sensitive_viewed', actorId: ownerId, resourceId: wrong.id },
    });
    expect(viewed).toBe(1);
  });

  it('finds a record by its id and shows the other records of the same operation', async () => {
    const me = await phoneSignIn(ctx, IP, 'customer');
    const signedIn = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'auth.signed_in', actorId: me.userId },
    });
    const found = await reader.get(`/admin/audit/events?q=${signedIn.id}`).expect(200);
    expect((found.body.rows as Row[]).map((r) => r.id)).toEqual([signedIn.id]);
    const one = await reader.get(`/admin/audit/events/${signedIn.id}`).expect(200);
    expect(one.body).toMatchObject({
      id: signedIn.id,
      source: 'customer-app',
      hash: signedIn.hash,
      prevHash: signedIn.prevHash,
      chainOk: true,
      linked: [],
    });
    await reader.get('/admin/audit/events/not-a-record').expect(404, { code: 'NOT_FOUND' });
  });

  it('records a search once a minute, not on every page or refresh', async () => {
    const q = `search-${tag}`;
    await guard.get(`/admin/audit/events?q=${q}`).expect(200);
    await guard.get(`/admin/audit/events?q=${q}&limit=10`).expect(200);
    const n = await ctx.prisma.auditEvent.count({
      where: { action: 'audit.searched', reason: { contains: q } },
    });
    expect(n).toBe(1);
  });

  it('exports CSV only with audit.export, with formula cells made safe', async () => {
    await reader.get('/admin/audit/events.csv').expect(403, { code: 'NOT_ALLOWED' });
    const res = await owner
      .get(`/admin/audit/events.csv?from=${today()}&to=${today()}&actor=admin`)
      .expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const text = res.text;
    expect(text.split('\r\n')[0]).toContain('IP address');
    // "=Owner …" would run as a formula in a spreadsheet.
    expect(text).toContain(`"'=Owner ${tag}"`);
    expect(text).not.toMatch(/(^|,)=Owner/m);
    const exported = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'audit.exported', actorId: ownerId },
    });
    expect(exported).toMatchObject({ security: true, category: 'security' });
  });

  it("shows a person's history oldest first", async () => {
    const res = await reader.get(`/admin/audit/history?subject=staff&id=${readerId}`).expect(200);
    expect(res.body).toMatchObject({ subject: 'staff', id: readerId, name: `Reader ${tag}` });
    const rows = res.body.rows as Row[];
    expect(rows[0]?.action).toBe('staff.signed_in');
    await reader
      .get('/admin/audit/history?subject=customer&id=0198f000-0000-7000-8000-000000000000')
      .expect(404, { code: 'NOT_FOUND' });
  });

  it("shows a driver's current name on records written before the name was known", async () => {
    const me = await phoneSignIn(ctx, IP, 'driver');
    await me.as
      .put('/drivers/me/documents/licence')
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg())
      .expect(200);
    const sent = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'driver.document_sent', actorId: me.userId },
    });
    expect(sent.actorName).toBe('Driver');
    const name = `Kofi Later ${tag}`;
    await ctx.prisma.driverProfile.update({
      where: { userId: me.userId },
      data: { fullName: name },
    });

    const found = await reader
      .get(`/admin/audit/events?actor=driver&q=${encodeURIComponent(name)}`)
      .expect(200);
    const rows = found.body.rows as (Row & { actor: { name: string } })[];
    expect(rows.map((r) => r.id)).toContain(sent.id);
    expect(rows.find((r) => r.id === sent.id)?.actor.name).toBe(name);
    const one = await reader.get(`/admin/audit/events/${sent.id}`).expect(200);
    expect(one.body.actor).toMatchObject({ id: me.userId, name });
    const history = await reader
      .get(`/admin/audit/history?subject=driver&id=${me.userId}`)
      .expect(200);
    expect((history.body.rows as Row[]).find((r) => r.id === sent.id)?.actor).toMatchObject({
      name,
    });
    const csv = await owner
      .get(
        `/admin/audit/events.csv?from=${today()}&to=${today()}&actor=driver&q=${encodeURIComponent(name)}`,
      )
      .expect(200);
    expect(csv.text).toContain(`${sent.id},`);
    expect(csv.text).toContain(name);

    // The stored record, and so its hash, stays as written.
    const after = await ctx.prisma.auditEvent.findUniqueOrThrow({ where: { id: sent.id } });
    expect(after).toMatchObject({ actorName: 'Driver', hash: sent.hash });
  });

  it('lists staff changes for Team "Recent changes", not sign-ins or searches', async () => {
    await owner
      .post('/admin/team/invites')
      .send({ fullName: `Invitee ${tag}`, email: `invitee.${tag}@tonx.test`, role: 'support' })
      .expect(201);
    const res = await reader.get('/admin/audit?limit=50').expect(200);
    const rows = res.body.rows as { who: string; what: string }[];
    expect(rows).toContainEqual(
      expect.objectContaining({ who: `=Owner ${tag}`, what: `Invited Invitee ${tag} as Support` }),
    );
    expect(rows.some((r) => r.what.startsWith('Logged in') || r.what.startsWith('Searched'))).toBe(
      false,
    );
  });

  it('has no way to write, change or delete a record', async () => {
    await owner.post('/admin/audit/events').send({}).expect(404);
    await owner.delete(`/admin/audit/events/${ownerId}`).expect(404);
  });
});
