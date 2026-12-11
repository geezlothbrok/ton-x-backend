import { RenewalsService } from '../../src/renewals/renewals.service.js';
import { createTestApp } from '../setup/app.js';
import { caller, createStaff, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { fakeJpeg, inDays, registeredDriver } from '../setup/drivers.js';

const IP = '10.4.8.1';

type Admin = Awaited<ReturnType<typeof staffSignIn>>;
type Doc = {
  id: string;
  status: string;
  endsOn: string | null;
  renewal?: { state: string; endsOn: string; message?: string };
};

/** Renewed papers after approval (D-047). */
describe('renewed papers (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let admin: Admin;
  let looker: Admin;

  beforeAll(async () => {
    ctx = await createTestApp();
    admin = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, {
        permissions: ['approvals.view', 'approvals.decide'],
        name: 'Esi Nyarko',
      }),
    );
    looker = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['approvals.view'] }),
    );
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /** A driver approved through the admin routes; insurance ends in `insuranceDays`. */
  async function approvedDriver(insuranceDays = 5) {
    const { driver } = await registeredDriver(ctx, IP);
    const id = driver.userId;
    for (const paper of ['ghana-card', 'selfie', 'licence', 'roadworthy', 'registration']) {
      await admin.put(`/admin/approvals/${id}/papers/${paper}`).send({ verdict: 'ok' }).expect(200);
    }
    await admin
      .put(`/admin/approvals/${id}/papers/insurance`)
      .send({ verdict: 'ok', endsOn: inDays(insuranceDays) })
      .expect(200);
    await admin.post(`/admin/approvals/${id}/approve`).expect(200);
    return driver;
  }

  const renew = (driver: SignedInUser, paper: string, endsOn: string) =>
    driver.as
      .put(`/drivers/me/renewals/${paper}?endsOn=${endsOn}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg());

  const docs = async (driver: SignedInUser) =>
    (await driver.as.get('/drivers/me/documents').expect(200)).body as Doc[];

  const news = async (userId: string, kind: 'paper_checked' | 'paper_ending') =>
    (
      await ctx.prisma.notification.findMany({
        where: { userId, kind },
        orderBy: { createdAt: 'asc' },
        select: { title: true, link: true },
      })
    ).filter((n) => kind === 'paper_checked' || n.title.includes('insurance'));

  const waitingId = async (driverId: string) =>
    (
      await ctx.prisma.paperRenewal.findFirstOrThrow({
        where: { driverId, status: 'waiting' },
      })
    ).id;

  it('lets approved drivers send a dated paper only, one at a time, with a date not passed', async () => {
    const { driver: waiting } = await registeredDriver(ctx, IP);
    await renew(waiting, 'insurance', inDays(300)).expect(409, { code: 'NOT_APPROVED' });

    const driver = await approvedDriver();
    // The Ghana Card, registration and selfie go through support.
    await renew(driver, 'ghana-card', inDays(300)).expect(400);
    await renew(driver, 'insurance', inDays(-1)).expect(400);
    await renew(driver, 'insurance', 'soon').expect(400);
    // The registration upload is still closed after approval.
    await driver.as
      .put('/drivers/me/documents/insurance')
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg())
      .expect(409, { code: 'PAPERS_LOCKED', approval: 'approved' });

    const sent = await renew(driver, 'insurance', inDays(370)).expect(200);
    expect(sent.body).toEqual({ paper: 'insurance', state: 'checking', endsOn: inDays(370) });
    await renew(driver, 'insurance', inDays(371)).expect(409, {
      code: 'RENEWAL_WAITING',
      paper: 'insurance',
    });
    // Another paper can be renewed at the same time.
    await renew(driver, 'licence', inDays(1000)).expect(200);

    const insurance = (await docs(driver)).find((d) => d.id === 'insurance')!;
    // The paper in use is unchanged while the new one is checked.
    expect(insurance).toMatchObject({
      status: 'renew',
      endsOn: inDays(5),
      renewal: { state: 'checking', endsOn: inDays(370) },
    });
    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { driverId: driver.userId, action: 'driver.paper_renewed' },
    });
    expect(audit.source).toBe('driver_app');
  });

  it('lists waiting renewals by when the paper in use ends; needs approvals.view', async () => {
    const later = await approvedDriver(40);
    const sooner = await approvedDriver(2);
    await renew(later, 'insurance', inDays(400)).expect(200);
    await renew(sooner, 'insurance', inDays(400)).expect(200);

    const res = await looker.get('/admin/approvals/renewals?limit=100').expect(200);
    const rows = res.body.rows as { driverId: string }[];
    const ids = rows.map((r) => r.driverId);
    expect(ids.indexOf(sooner.userId)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(sooner.userId)).toBeLessThan(ids.indexOf(later.userId));
    expect(rows.find((r) => r.driverId === sooner.userId)).toMatchObject({
      driver: 'Kofi Boateng',
      truck: expect.stringMatching(/^Kia Bongo · [A-Z]{2} \d{4}-\d{2}$/),
      paper: 'insurance',
      title: 'Insurance',
      currentEndsOn: inDays(2),
      newEndsOn: inDays(400),
    });

    const nobody = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['customers.view'] }),
    );
    await nobody.get('/admin/approvals/renewals').expect(403);
    await caller(ctx.http, IP).get('/admin/approvals/renewals').expect(401);
  });

  it('shows both photos through links that work, and records who looked', async () => {
    const driver = await approvedDriver();
    await renew(driver, 'insurance', inDays(365)).expect(200);
    const id = await waitingId(driver.userId);
    const res = await looker.get(`/admin/approvals/renewals/${id}`).expect(200);
    expect(res.body).toMatchObject({
      id,
      current: { photoLabel: 'Insurance in use now' },
      next: { photoLabel: 'New insurance' },
    });
    expect(res.body.decided).toBeUndefined();
    for (const url of [res.body.current.photoUrl, res.body.next.photoUrl] as string[]) {
      const photo = await fetch(url);
      expect(photo.status).toBe(200);
      expect(photo.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(res.body.current.photoUrl).not.toBe(res.body.next.photoUrl);
    await looker.get(`/admin/approvals/renewals/${id}`).expect(200);
    expect(
      await ctx.prisma.auditEvent.count({
        where: { driverId: driver.userId, action: 'driver.papers_viewed' },
      }),
    ).toBe(1);
    await looker.get('/admin/approvals/renewals/00000000-0000-7000-8000-000000000000').expect(404);
  });

  it('"Looks right" replaces the paper in use, deletes the old photo and texts the driver', async () => {
    const driver = await approvedDriver();
    await renew(driver, 'insurance', inDays(365)).expect(200);
    const id = await waitingId(driver.userId);
    const before = await ctx.prisma.driverFile.findFirstOrThrow({
      where: { driverId: driver.userId, kind: 'insurance' },
    });
    const renewal = await ctx.prisma.paperRenewal.findUniqueOrThrow({ where: { id } });

    // Looking is not deciding.
    await looker.put(`/admin/approvals/renewals/${id}`).send({ verdict: 'ok' }).expect(403);
    await admin
      .put(`/admin/approvals/renewals/${id}`)
      .send({ verdict: 'ok', endsOn: inDays(-2) })
      .expect(422, { code: 'PAPER_ENDED', paper: 'insurance' });

    // The admin corrects the date read from the photo.
    const res = await admin
      .put(`/admin/approvals/renewals/${id}`)
      .send({ verdict: 'ok', endsOn: inDays(366) })
      .expect(200);
    expect(res.body).toMatchObject({
      newEndsOn: inDays(366),
      decided: { verdict: 'ok', by: 'Esi Nyarko' },
    });
    expect(res.body.next.photoUrl).toBeUndefined();

    const after = await ctx.prisma.driverFile.findFirstOrThrow({
      where: { driverId: driver.userId, kind: 'insurance' },
    });
    expect(after.storageKey).toBe(renewal.storageKey);
    expect(after.sha256).toBe(renewal.sha256);
    expect(after.vehicleId).toBe(before.vehicleId);
    await expect(ctx.storage.read(before.storageKey)).rejects.toThrow();
    expect(await ctx.storage.read(after.storageKey)).toHaveLength(renewal.sizeBytes);

    const insurance = (await docs(driver)).find((d) => d.id === 'insurance')!;
    expect(insurance).toEqual({
      id: 'insurance',
      title: 'Insurance',
      endsOn: inDays(366),
      status: 'valid',
    });
    expect(ctx.sms.lastMessageTo(driver.phone)).toMatch(/^TON X: Your new insurance looks right/);
    // And in the app (D-087).
    expect(await news(driver.userId, 'paper_checked')).toEqual([
      { title: 'Your new insurance looks right', link: { pathname: '/account/documents' } },
    ]);

    await admin
      .put(`/admin/approvals/renewals/${id}`)
      .send({ verdict: 'redo', message: 'Too late' })
      .expect(409, { code: 'ALREADY_DECIDED', status: 'ok' });
    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { driverId: driver.userId, action: 'driver.renewal_checked' },
    });
    expect(audit.changes).toEqual([
      { field: 'insurance', label: 'Insurance', before: 'New photo waiting', after: 'Looks right' },
      { field: 'insurance.endsOn', label: 'Ends', before: inDays(5), after: inDays(366) },
    ]);
    // Gone from the list.
    const list = await admin.get('/admin/approvals/renewals?limit=100').expect(200);
    expect((list.body.rows as { id: string }[]).some((r) => r.id === id)).toBe(false);
  });

  it('"Ask for a new photo" needs a message, which the driver reads; then they send again', async () => {
    const driver = await approvedDriver();
    await renew(driver, 'insurance', inDays(365)).expect(200);
    const id = await waitingId(driver.userId);
    const renewal = await ctx.prisma.paperRenewal.findUniqueOrThrow({ where: { id } });

    await admin
      .put(`/admin/approvals/renewals/${id}`)
      .send({ verdict: 'redo', message: '  ' })
      .expect(422, { code: 'MESSAGE_NEEDED' });
    const message = 'The policy number is cut off. Take the photo again with the whole page.';
    const res = await admin
      .put(`/admin/approvals/renewals/${id}`)
      .send({ verdict: 'redo', message })
      .expect(200);
    expect(res.body.decided).toMatchObject({ verdict: 'redo', message });
    await expect(ctx.storage.read(renewal.storageKey!)).rejects.toThrow();

    const insurance = (await docs(driver)).find((d) => d.id === 'insurance')!;
    expect(insurance).toMatchObject({
      status: 'renew',
      endsOn: inDays(5),
      renewal: { state: 'fix', message },
    });
    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { driverId: driver.userId, action: 'driver.renewal_checked' },
    });
    expect(audit.reason).toBe(message);
    expect(await news(driver.userId, 'paper_checked')).toEqual([
      { title: 'Send a new photo of your insurance', link: { pathname: '/account/documents' } },
    ]);
    expect(
      (
        await ctx.prisma.notification.findFirstOrThrow({
          where: { userId: driver.userId, kind: 'paper_checked' },
        })
      ).body,
    ).toBe(message);

    await renew(driver, 'insurance', inDays(365)).expect(200);
    const again = (await docs(driver)).find((d) => d.id === 'insurance')!;
    expect(again.renewal).toMatchObject({ state: 'checking' });
  });

  it('reminds drivers before a paper ends, on the day and after, once each (D-087)', async () => {
    const papers = ctx.app.get(RenewalsService);
    const week = await approvedDriver(7);
    const five = await approvedDriver(5);
    const sent = await approvedDriver(3);
    await renew(sent, 'insurance', inDays(365)).expect(200);
    const only = [week.userId, five.userId, sent.userId];

    await papers.autoRemind(new Date(), only);
    await papers.autoRemind(new Date(), only);
    expect(await news(week.userId, 'paper_ending')).toEqual([
      { title: 'Your insurance ends in 7 days', link: { pathname: '/account/documents' } },
    ]);
    // Five days is not a reminder day; a new photo waiting to be checked stops them.
    expect(await news(five.userId, 'paper_ending')).toEqual([]);
    expect(await news(sent.userId, 'paper_ending')).toEqual([]);

    // The day it ends, and the day after.
    const at = (days: number) => new Date(Date.now() + days * 86_400_000);
    await papers.autoRemind(at(7), [week.userId]);
    await papers.autoRemind(at(8), [week.userId]);
    expect((await news(week.userId, 'paper_ending')).map((n) => n.title)).toEqual([
      'Your insurance ends in 7 days',
      'Your insurance ends today',
      'Your insurance has ended',
    ]);
  });
});
