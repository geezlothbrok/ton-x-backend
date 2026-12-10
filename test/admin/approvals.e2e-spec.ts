import { createTestApp } from '../setup/app.js';
import { caller, createStaff, staffSignIn } from '../setup/clients.js';
import { fakeJpeg, inDays, registeredDriver, sendPhotos } from '../setup/drivers.js';

const IP = '10.4.6.1';

type Admin = Awaited<ReturnType<typeof staffSignIn>>;
type Paper = {
  id: string;
  verdict: string;
  sent: boolean;
  photos: { url: string }[];
  typed: { label: string; value: string }[];
};

/** Admin approvals of new drivers (step 5, D-030, D-045). */
describe('admin approvals (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let admin: Admin;
  let looker: Admin;

  beforeAll(async () => {
    ctx = await createTestApp();
    admin = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, {
        permissions: ['approvals.view', 'approvals.decide', 'trucks.view'],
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

  const allLookRight = async (id: string) => {
    for (const paper of ['ghana-card', 'selfie', 'licence', 'roadworthy', 'registration']) {
      await admin.put(`/admin/approvals/${id}/papers/${paper}`).send({ verdict: 'ok' }).expect(200);
    }
    await admin
      .put(`/admin/approvals/${id}/papers/insurance`)
      .send({ verdict: 'ok', endsOn: inDays(3) })
      .expect(200);
  };

  it('lists waiting drivers oldest first, and needs approvals.view', async () => {
    const a = await registeredDriver(ctx, IP);
    const b = await registeredDriver(ctx, IP);
    await ctx.prisma.driverProfile.update({
      where: { userId: b.driver.userId },
      data: { submittedAt: new Date('2026-01-01T08:00:00Z') },
    });
    const res = await admin.get('/admin/approvals?limit=100').expect(200);
    const ids = (res.body.rows as { id: string }[]).map((r) => r.id);
    expect(ids.indexOf(b.driver.userId)).toBeLessThan(ids.indexOf(a.driver.userId));
    expect((res.body.rows as { id: string }[]).find((r) => r.id === a.driver.userId)).toMatchObject(
      {
        name: 'Kofi Boateng',
        truck: 'Kia Bongo',
        city: 'Accra',
        papersIn: 6,
        papersTotal: 6,
      },
    );
    const nobody = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['customers.view'] }),
    );
    await nobody.get('/admin/approvals').expect(403);
    await caller(ctx.http, IP).get('/admin/approvals').expect(401);
  });

  it('shows the six papers with photo links that work, and records who looked', async () => {
    const { driver, form } = await registeredDriver(ctx, IP);
    const res = await admin.get(`/admin/approvals/${driver.userId}`).expect(200);
    expect(res.body).toMatchObject({
      name: 'Kofi Boateng',
      phone: driver.phone,
      status: 'waiting',
      truck: { type: 'Kia Bongo', art: 'light-kia-bongo' },
    });
    const papers = res.body.papers as Paper[];
    expect(papers.map((p) => p.id)).toEqual([
      'ghana-card',
      'selfie',
      'licence',
      'roadworthy',
      'insurance',
      'registration',
    ]);
    expect(papers.every((p) => p.sent && p.verdict === 'unchecked')).toBe(true);
    expect(papers[0].photos).toHaveLength(2);
    expect(papers[5].photos).toHaveLength(4);
    expect(papers[0].typed).toEqual([
      { label: 'Name typed', value: 'Kofi Boateng' },
      { label: 'Date of birth typed', value: '14 Mar 1990' },
    ]);
    expect(papers[3].typed[0]).toEqual({ label: 'Plate typed', value: res.body.truck.plate });
    expect(res.body.truck.plate).toMatch(/^[A-Z]{2} \d{4}-\d{2}$/);
    expect(form.truck.plate).toContain(' - ');

    const photo = await fetch(papers[1].photos[0].url);
    expect(photo.status).toBe(200);
    expect(photo.headers.get('content-type')).toBe('image/jpeg');
    expect(photo.headers.get('cache-control')).toBe('private, no-store');
    // The link is signed: changing it breaks it.
    const tampered = await fetch(papers[1].photos[0].url.replace('selfie', 'licence'));
    expect(tampered.status).toBeGreaterThanOrEqual(400);

    await admin.get(`/admin/approvals/${driver.userId}`).expect(200);
    const views = await ctx.prisma.auditEvent.count({
      where: { driverId: driver.userId, action: 'driver.papers_viewed' },
    });
    expect(views).toBe(1);
  });

  it('saves each verdict at once; dated papers need an end date that has not passed', async () => {
    const { driver } = await registeredDriver(ctx, IP);
    const url = `/admin/approvals/${driver.userId}/papers`;
    // The driver typed the roadworthy end date, so "Looks right" is enough.
    await admin.put(`${url}/roadworthy`).send({ verdict: 'ok' }).expect(200);
    // Nobody typed the insurance end date yet.
    await admin
      .put(`${url}/insurance`)
      .send({ verdict: 'ok' })
      .expect(422, { code: 'ENDS_ON_NEEDED', paper: 'insurance' });
    await admin
      .put(`${url}/insurance`)
      .send({ verdict: 'ok', endsOn: inDays(-1) })
      .expect(422, { code: 'PAPER_ENDED', paper: 'insurance' });
    await admin
      .put(`${url}/selfie`)
      .send({ verdict: 'ok', endsOn: inDays(9) })
      .expect(422);
    const res = await admin
      .put(`${url}/insurance`)
      .send({ verdict: 'ok', endsOn: inDays(300) })
      .expect(200);
    const insurance = (res.body.papers as Paper[]).find((p) => p.id === 'insurance')!;
    expect(insurance.verdict).toBe('ok');
    expect(insurance.typed).toContainEqual(expect.objectContaining({ label: 'Ends' }));
    // Looking is not deciding.
    await looker.put(`${url}/selfie`).send({ verdict: 'ok' }).expect(403);
  });

  it('approves only when all six look right', async () => {
    const { driver } = await registeredDriver(ctx, IP);
    await admin
      .put(`/admin/approvals/${driver.userId}/papers/selfie`)
      .send({ verdict: 'ok' })
      .expect(200);
    await admin
      .post(`/admin/approvals/${driver.userId}/approve`)
      .expect(409, { code: 'PAPERS_LEFT', left: 5 });
  });

  it('sends back with a message; the driver fixes only what was asked and sends again', async () => {
    const { driver } = await registeredDriver(ctx, IP);
    const id = driver.userId;
    await admin
      .post(`/admin/approvals/${id}/send-back`)
      .send({ reason: 'photo', message: 'Retake it' })
      .expect(409, { code: 'NO_PAPER_MARKED' });
    await admin
      .put(`/admin/approvals/${id}/papers/roadworthy`)
      .send({ verdict: 'redo' })
      .expect(200);
    await admin
      .post(`/admin/approvals/${id}/send-back`)
      .send({ reason: 'photo', message: '   ' })
      .expect(422);
    const message = 'Your roadworthy photo is blurred. Take it again and we will recheck it first.';
    const sent = await admin
      .post(`/admin/approvals/${id}/send-back`)
      .send({ reason: 'photo', message })
      .expect(200);
    expect(sent.body.status).toBe('sent_back');

    const status = await driver.as.get('/drivers/me/registration/status').expect(200);
    expect(status.body).toMatchObject({
      approval: 'needs_fix',
      checks: [{ state: 'done' }, { state: 'checking' }, { label: 'Truck papers', state: 'fix' }],
      fix: {
        paper: 'roadworthy',
        document: 'roadworthy',
        title: 'Roadworthy',
        reason: message,
        short: 'Photo not clear',
      },
    });
    // Decided already: a second admin cannot act on it now.
    await admin
      .post(`/admin/approvals/${id}/approve`)
      .expect(409, { code: 'ALREADY_DECIDED', status: 'sent_back' });

    await driver.as
      .put('/drivers/me/documents/selfie')
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg())
      .expect(409, { code: 'NOT_ASKED', paper: 'selfie' });
    await driver.as
      .post('/drivers/me/registration/resend')
      .send({})
      .expect(422, { code: 'PAPERS_MISSING', documents: ['roadworthy'] });
    await sendPhotos(driver, ['roadworthy']);
    await driver.as
      .post('/drivers/me/registration/resend')
      .send({ papers: { roadworthy: inDays(200) } })
      .expect(200, { approval: 'pending' });

    const again = await admin.get(`/admin/approvals/${id}`).expect(200);
    expect(again.body.status).toBe('waiting');
    const roadworthy = (again.body.papers as Paper[]).find((p) => p.id === 'roadworthy')!;
    expect(roadworthy.verdict).toBe('unchecked');
    expect(roadworthy.typed).toContainEqual({ label: 'Ends', value: expect.any(String) });
    await driver.as.post('/drivers/me/registration/resend').send({}).expect(409);
  });

  it('needs one new photo of each paper asked for, not every photo of it', async () => {
    const { driver } = await registeredDriver(ctx, IP);
    const id = driver.userId;
    for (const paper of ['ghana-card', 'registration']) {
      await admin
        .put(`/admin/approvals/${id}/papers/${paper}`)
        .send({ verdict: 'redo' })
        .expect(200);
    }
    await admin
      .post(`/admin/approvals/${id}/send-back`)
      .send({ reason: 'photo', message: 'Two photos are not clear.' })
      .expect(200);
    const status = await driver.as.get('/drivers/me/registration/status').expect(200);
    expect((status.body.fixes as { paper: string }[]).map((f) => f.paper)).toEqual([
      'ghana-card',
      'registration',
    ]);
    await sendPhotos(driver, ['ghana-card-back']);
    await driver.as
      .post('/drivers/me/registration/resend')
      .send({})
      .expect(422, { code: 'PAPERS_MISSING', documents: ['registration'] });
    await sendPhotos(driver, ['truck-side']);
    await driver.as.post('/drivers/me/registration/resend').send({}).expect(200);
  });

  it('lets only one of two admins decide at the same moment', async () => {
    const { driver } = await registeredDriver(ctx, IP);
    await allLookRight(driver.userId);
    const results = await Promise.all([
      admin.post(`/admin/approvals/${driver.userId}/approve`),
      admin.post(`/admin/approvals/${driver.userId}/approve`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      await ctx.prisma.auditEvent.count({
        where: { driverId: driver.userId, action: 'driver.approved' },
      }),
    ).toBe(1);
  });

  it('approves: the driver is in, their papers show end dates, and ending papers are listed', async () => {
    const { driver } = await registeredDriver(ctx, IP);
    await allLookRight(driver.userId);
    const res = await admin.post(`/admin/approvals/${driver.userId}/approve`).expect(200);
    expect(res.body.status).toBe('approved');
    const p = await ctx.prisma.driverProfile.findUniqueOrThrow({
      where: { userId: driver.userId },
    });
    expect(p.approval).toBe('approved');
    expect(p.approvedAt).toBeInstanceOf(Date);

    const status = await driver.as.get('/drivers/me/registration/status').expect(200);
    expect((status.body.checks as { state: string }[]).every((c) => c.state === 'done')).toBe(true);
    const papers = await driver.as.get('/drivers/me/documents').expect(200);
    expect(papers.body[0]).toEqual({
      id: 'insurance',
      title: 'Insurance',
      endsOn: inDays(3),
      status: 'renew',
    });
    expect(
      (papers.body as { id: string; status: string }[]).find((x) => x.id === 'licence')?.status,
    ).toBe('valid');
    const trucks = await driver.as.get('/drivers/me/trucks').expect(200);
    expect(trucks.body[0].status).toBe('in_use');

    const ending = await admin.get('/admin/papers/ending?limit=100').expect(200);
    expect(ending.body.rows).toContainEqual(
      expect.objectContaining({
        driverId: driver.userId,
        driver: 'Kofi Boateng',
        paper: 'Insurance',
        endsOn: inDays(3),
        daysLeft: 3,
      }),
    );
    await looker.get('/admin/papers/ending').expect(403);

    // "You are approved" is shown once, on any phone the driver signs in on.
    await driver.as.post('/drivers/me/welcomed').expect(200, { ok: true });
    const seen = await ctx.prisma.driverProfile.findUniqueOrThrow({
      where: { userId: driver.userId },
    });
    expect(seen.welcomedAt).toBeInstanceOf(Date);
    await admin.get(`/admin/approvals/${driver.userId}`).expect(200);
  });
});
