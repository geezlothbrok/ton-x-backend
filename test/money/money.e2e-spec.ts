import { randomBytes } from 'node:crypto';
import { AdminFeesService } from '../../src/money/admin-fees.service.js';
import { RemindersRunner } from '../../src/reminders/reminders.runner.js';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';

let ipCount = 0;
const nextIp = () => `10.8.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const tag = () => randomBytes(3).toString('hex');
const momoId = () => `MM${randomBytes(5).toString('hex').toUpperCase()}`;
const ACCRA = { latitude: 5.5683, longitude: -0.2367, accuracy: 10, heading: 0, speed: 0 };

/** Money (Phase 5 step 1, D-055): weekly fees, "I have paid", Payments and Driver fees. */
describe('money (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let typeId: string;
  let customer: SignedInUser;
  let finance: Awaited<ReturnType<typeof staffSignIn>>;
  let viewer: Awaited<ReturnType<typeof staffSignIn>>;
  let promoId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    const name = `Test money ${tag()}`;
    const t = await ctx.prisma.truckType.create({
      data: {
        name,
        nameKey: name.toLowerCase(),
        category: 'light',
        canCarry: 'Up to 1.5 tonnes',
        goodFor: 'Tests',
        hidden: false,
        sortOrder: 0,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    typeId = t.id;
    customer = await phoneSignIn(ctx, nextIp(), 'customer');
    finance = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        role: 'finance',
        name: 'Ama Finance',
        permissions: ['payments.view', 'payments.change', 'fees.view', 'fees.change'],
      }),
    );
    const viewerStaff = await createStaff(ctx, { permissions: ['payments.view', 'fees.view'] });
    viewer = await staffSignIn(ctx, nextIp(), viewerStaff);
    const promo = await ctx.prisma.promo.create({
      data: {
        code: `M${tag().toUpperCase()}`,
        kind: 'cedis',
        amount: 100,
        worksOn: 'all',
        maxUses: 10,
        lastDay: new Date(Date.now() + 30 * DAY),
        createdById: viewerStaff.id,
      },
    });
    promoId = promo.id;
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /** An approved driver with a truck and papers in date. */
  async function driver(fullName = `Kofi Money ${tag()}`) {
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    const plate = uniquePlate().replace(/[\s-]/g, '');
    const v = await ctx.prisma.vehicle.create({
      data: {
        truckTypeId: typeId,
        plate,
        activePlate: plate,
        year: 2018,
        colour: 'White',
        maxLoadKg: 1500,
        owner: 'driver',
        maxDistanceKm: 300,
        cargoTypes: ['general'],
        capabilitiesVerifiedAt: new Date(),
      },
    });
    await ctx.prisma.driverProfile.update({
      where: { userId: d.userId },
      data: {
        fullName,
        approval: 'approved',
        submittedAt: new Date(),
        approvedAt: new Date(),
        vehicleId: v.id,
      },
    });
    return { ...d, name: fullName, vehicleId: v.id };
  }

  /**
   * A trip saved straight to the database (the trip steps have their own tests): GH₵ 450
   * fare, 15% fee, so GH₵ 67.50 owed unless a promo applies.
   */
  async function trip(
    d: Awaited<ReturnType<typeof driver>>,
    o: {
      daysAgo?: number;
      discountP?: number;
      customerPaid?: boolean;
      noPay?: boolean;
    } = {},
  ) {
    const at = new Date(Date.now() - (o.daysAgo ?? 0) * DAY - 60_000);
    const discountP = o.discountP ?? 0;
    const b = await ctx.prisma.booking.create({
      data: {
        customerId: customer.userId,
        truckTypeId: typeId,
        status: o.noPay ? 'delivered' : 'completed',
        goodsKind: 'spare_parts',
        weight: 'under_1t',
        helpers: 0,
        distanceM: 10_000,
        durationS: 1200,
        estimate: true,
        baseFareP: 10_000,
        distanceFareP: 35_000,
        helpersFareP: 0,
        subtotalP: 45_000,
        discountP,
        ...(discountP > 0 && { promoId }),
        totalP: 45_000 - discountP,
        feeBasisPoints: 1500,
        idempotencyKey: `k_${tag()}${tag()}`,
        requestHash: 'test',
        driverId: d.userId,
        vehicleId: d.vehicleId,
        acceptedAt: at,
        pinEnc: Buffer.from('test'),
        arrivedPickupAt: at,
        loadedAt: at,
        arrivedDropoffAt: at,
        deliveredAt: at,
        receivedBy: 'Receiver',
        signature: 'M1 1 L2 2',
        ...(!o.noPay && { completedAt: at }),
        ...(o.customerPaid && { customerPaidAt: at }),
      },
    });
    if (o.noPay)
      await ctx.prisma.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: 'no_pay_reported',
          actorType: 'driver',
          actorId: d.userId,
          data: { reason: 'refused' },
        },
      });
    return { id: b.id, tripId: `TX-${b.number}` };
  }

  interface FeesDue {
    amount: number;
    dueOn: string;
    overdue: boolean;
    reference: string;
    days: { date: string; trips: number; amount: number }[];
    payTo: Record<string, string | null>;
    reported?: { transactionId: string; amount: number; at: string };
  }
  const fees = async (d: SignedInUser) =>
    (await d.as.get('/drivers/me/fees').expect(200)).body as FeesDue;
  const adminFees = async (q: string) =>
    (await finance.get('/admin/fees').query({ q }).expect(200)).body as {
      rows: { id: string; status: string; amount: number; paidBy?: object; dueOn: string }[];
    };
  const online = (d: SignedInUser) =>
    d.as.post('/drivers/me/online').send({ position: { ...ACCRA, at: new Date().toISOString() } });

  it('adds up this week and shows it to the driver', async () => {
    const d = await driver();
    await trip(d);
    await trip(d, { customerPaid: true });
    const f = await fees(d);
    expect(f.amount).toBe(135);
    expect(f.overdue).toBe(false);
    expect(f.reference).toMatch(/^TXD-\d{4,}$/);
    expect(f.days).toEqual([{ date: today(), trips: 2, amount: 135 }]);
    expect(f.payTo).toEqual({ momoNumber: null, momoName: null, office: null });
    expect(f.reported).toBeUndefined();
    expect(new Date(`${f.dueOn}T00:00:00Z`).getUTCDay()).toBe(1);

    const e = (await d.as.get('/drivers/me/earnings').expect(200)).body;
    expect(e.days).toHaveLength(7);
    expect(e.days[6]).toEqual({ date: today(), keep: 765 });
    expect(e).toMatchObject({ trips: 2, cashCollected: 900, fees: 135, keep: 765 });
    expect(e.hoursOnline).toBe(0);
    expect(e.score).toEqual({ rating: null, completedPct: 100 });

    // Looking twice adds nothing twice.
    expect((await fees(d)).amount).toBe(135);
    const statements = await ctx.prisma.driverFeeStatement.findMany({
      where: { driverId: d.userId },
    });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({ trips: 2, amountP: 13_500, cashP: 90_000 });
  });

  it('counts hours online from every way of going online and offline (D-089)', async () => {
    const d = await driver();
    const spans = () =>
      ctx.prisma.driverOnlineSpan.findMany({
        where: { driverId: d.userId },
        orderBy: { startedAt: 'asc' },
      });
    await online(d).expect(200);
    // Going online again while online keeps the one open stretch.
    await online(d).expect(200);
    expect(await spans()).toEqual([expect.objectContaining({ endedAt: null })]);
    await d.as.post('/drivers/me/offline').expect(200);
    const [first] = await spans();
    expect(first.endedAt).not.toBeNull();

    // A phone that went quiet 40 minutes ago is online only until its last position.
    await online(d).expect(200);
    await ctx.prisma.$executeRaw`
      UPDATE driver_online_spans SET started_at = now() - interval '2 hours'
      WHERE driver_id = ${d.userId}::uuid AND ended_at IS NULL`;
    await ctx.prisma.$executeRaw`
      UPDATE driver_presence SET received_at = now() - interval '40 minutes'
      WHERE driver_id = ${d.userId}::uuid`;
    // The same change the sweep for quiet phones makes.
    await ctx.prisma.$executeRaw`
      UPDATE driver_presence SET online = false, online_since = NULL, lat = NULL, lng = NULL,
        location = NULL, accuracy_m = NULL, heading = NULL, speed_kmh = NULL
      WHERE driver_id = ${d.userId}::uuid`;
    const quiet = (await spans())[0];
    expect((quiet.endedAt!.getTime() - quiet.startedAt.getTime()) / 60_000).toBeCloseTo(80, 0);

    // Three hours yesterday, plus nine days ago (outside the 7 days): 3 + 1.3 + a few seconds.
    const h = 3_600_000;
    const now = Date.now();
    await ctx.prisma.driverOnlineSpan.createMany({
      data: [
        { driverId: d.userId, startedAt: new Date(now - 27 * h), endedAt: new Date(now - 24 * h) },
        {
          driverId: d.userId,
          startedAt: new Date(now - 9 * 24 * h),
          endedAt: new Date(now - 9 * 24 * h + h),
        },
      ],
    });
    const e = (await d.as.get('/drivers/me/earnings').expect(200)).body as { hoursOnline: number };
    expect(e.hoursOnline).toBe(4.3);
  });

  it('takes back a reported payment staff could not find (D-090)', async () => {
    const d = await driver();
    await trip(d, { daysAgo: 14 });
    await trip(d);
    const owed = (await fees(d)).amount;
    const id = momoId();
    await d.as
      .post('/drivers/me/fees/payments')
      .send({ transactionId: id, amount: owed })
      .expect(200);
    // Online with the payment waiting for staff.
    await online(d).expect(200);
    // The older (late) week first.
    const rows = (await adminFees(d.name)).rows
      .filter((r) => r.status === 'to_check')
      .sort((a, b) => a.dueOn.localeCompare(b.dueOn));
    expect(rows.length).toBe(2);

    await finance
      .post(`/admin/fees/${rows[0].id}/not-received`)
      .send({ reason: ' ' })
      .expect(422, { code: 'REASON_NEEDED' });
    const back = (
      await finance
        .post(`/admin/fees/${rows[0].id}/not-received`)
        .send({ reason: 'No payment with this ID in the TON X account.' })
        .expect(200)
    ).body as { status: string; notFound?: { momoId: string } };
    expect(back.status).toBe('late');
    // Late again: taken offline at once (D-090).
    expect(
      (await ctx.prisma.driverPresence.findUniqueOrThrow({ where: { driverId: d.userId } })).online,
    ).toBe(false);
    expect(back.notFound).toMatchObject({ momoId: id });
    // Every week the report covered goes back.
    expect((await adminFees(d.name)).rows.map((r) => r.status).sort()).toEqual(['late', 'owing']);
    await finance
      .post(`/admin/fees/${rows[0].id}/not-received`)
      .send({ reason: 'Again' })
      .expect(409, { code: 'NOT_REPORTED' });

    // The driver sees why, is locked out again, and is told.
    const f = await fees(d);
    expect(f).toMatchObject({ amount: owed, overdue: true });
    expect(f.reported).toBeUndefined();
    expect((f as FeesDue & { notFound?: object }).notFound).toMatchObject({
      transactionId: id,
      reason: 'No payment with this ID in the TON X account.',
    });
    await online(d).expect(402);
    const told = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: d.userId, kind: 'fee_not_found' },
    });
    expect(told.title).toBe('We could not find your fee payment');
    expect(told.body).toContain(id);
    expect(
      await ctx.prisma.auditEvent.count({
        where: { action: 'fee.not_received', driverId: d.userId },
      }),
    ).toBe(1);

    // That ID cannot be sent again; a new one can, and clears the message.
    expect(
      (
        await d.as
          .post('/drivers/me/fees/payments')
          .send({ transactionId: id, amount: owed })
          .expect(409)
      ).body.code,
    ).toBe('TRANSACTION_ID_NOT_FOUND');
    const next = momoId();
    await d.as
      .post('/drivers/me/fees/payments')
      .send({ transactionId: next, amount: owed })
      .expect(200);
    const after = (await fees(d)) as FeesDue & { notFound?: object };
    expect(after.reported).toMatchObject({ transactionId: next });
    expect(after.notFound).toBeUndefined();
    await online(d).expect(200);
    await d.as.post('/drivers/me/offline').expect(200);
  });

  it('locks a driver with late fees out of going online until they report paying', async () => {
    const d = await driver();
    await trip(d, { daysAgo: 14 });
    const f = await fees(d);
    expect(f).toMatchObject({ amount: 67.5, overdue: true });

    const refused = await online(d).expect(402);
    expect(refused.body).toMatchObject({ code: 'FEES_OVERDUE', amount: 67.5, dueOn: f.dueOn });
    const [row] = (await adminFees(d.name)).rows;
    expect(row).toMatchObject({ id: f.reference, status: 'late', amount: 67.5 });

    const pay = (body: object) => d.as.post('/drivers/me/fees/payments').send(body);
    expect((await pay({ transactionId: 'abc', amount: 67.5 }).expect(422)).body.code).toBe(
      'TRANSACTION_ID_INVALID',
    );
    const id = momoId();
    expect((await pay({ transactionId: id, amount: 60 }).expect(409)).body).toMatchObject({
      code: 'AMOUNT_CHANGED',
      amount: 67.5,
    });
    await pay({ transactionId: id.toLowerCase(), amount: 67.5 }).expect(200);
    // Sent again after a lost answer.
    await pay({ transactionId: id, amount: 67.5 }).expect(200);

    const after = await fees(d);
    expect(after).toMatchObject({ amount: 0, overdue: false });
    expect(after.reported).toMatchObject({ transactionId: id, amount: 67.5 });
    const res = await online(d);
    expect(res.status).not.toBe(402);
    await d.as.post('/drivers/me/offline').expect(200);

    const [checking] = (await adminFees(d.name)).rows;
    expect(checking).toMatchObject({ status: 'to_check', paidBy: { kind: 'momo', momoId: id } });

    // Another driver cannot use the same MoMo payment.
    const other = await driver();
    await trip(other);
    const o = await other.as
      .post('/drivers/me/fees/payments')
      .send({ transactionId: id, amount: 67.5 })
      .expect(409);
    expect(o.body.code).toBe('TRANSACTION_ID_USED');

    const audit = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'fee.reported', driverId: d.userId },
    });
    expect(audit).toMatchObject({ category: 'payment', source: 'driver_app' });
  });

  it('starts a new statement for trips after the driver paid early', async () => {
    const d = await driver();
    await trip(d);
    await d.as
      .post('/drivers/me/fees/payments')
      .send({ transactionId: momoId(), amount: 67.5 })
      .expect(200);
    await trip(d);
    const f = await fees(d);
    expect(f.amount).toBe(67.5);
    expect(f.reported).toMatchObject({ amount: 67.5 });
    const statements = await ctx.prisma.driverFeeStatement.findMany({
      where: { driverId: d.userId },
      orderBy: { number: 'asc' },
    });
    expect(statements).toHaveLength(2);
    expect(statements[0].periodStart).toEqual(statements[1].periodStart);
    expect(statements[1].reportedAt).toBeNull();
  });

  it('carries a week of promos into the next week', async () => {
    const d = await driver();
    // GH₵ 100 off a GH₵ 67.50 fee: TON X owes the driver GH₵ 32.50 for that week.
    await trip(d, { daysAgo: 14, discountP: 10_000 });
    await trip(d);
    const f = await fees(d);
    expect(f.amount).toBe(35);
    expect(f.overdue).toBe(false);
    const old = await ctx.prisma.driverFeeStatement.findFirst({
      where: { driverId: d.userId, amountP: { lt: 0 } },
    });
    expect(old).toMatchObject({ amountP: -3250 });
    expect(old!.carriedIntoId).not.toBeNull();
    // The credit week is not a row on the admin page.
    expect((await adminFees(d.name)).rows).toEqual([
      expect.objectContaining({ amount: 35, status: 'owing' }),
    ]);
  });

  it('reminds drivers by itself before, on and after the due day, once a day (D-086)', async () => {
    const d = await driver();
    await trip(d, { daysAgo: 14 });
    await fees(d);
    const st = await ctx.prisma.driverFeeStatement.findFirstOrThrow({
      where: { driverId: d.userId, amountP: { gt: 0 } },
    });
    const at = (days: number, hour = 10) =>
      new Date(st.dueOn.getTime() + days * DAY + hour * 3_600_000);
    const auto = ctx.app.get(AdminFeesService);
    const runner = ctx.app.get(RemindersRunner);

    // Before 9:00 nothing goes; the day before at 10:00 it does, once.
    expect(await runner.sweep(at(-1, 8))).toMatchObject({ fees: 0, papers: 0 });
    expect(await auto.autoRemind(at(-1), [d.userId])).toEqual({ reminded: 1 });
    expect(await auto.autoRemind(at(-1, 15), [d.userId])).toEqual({ reminded: 0 });
    // Not two days late; one day late it says "late".
    expect(await auto.autoRemind(at(2), [d.userId])).toEqual({ reminded: 0 });
    expect(await auto.autoRemind(at(1), [d.userId])).toEqual({ reminded: 1 });

    const news = await ctx.prisma.notification.findMany({
      where: { userId: d.userId, kind: 'fee_reminder' },
      orderBy: { createdAt: 'asc' },
    });
    expect(news.map((n) => n.title)).toEqual(['TON X fees are due', 'Your TON X fees are late']);
    const audit = await ctx.prisma.auditEvent.findMany({
      where: { driverId: d.userId, action: 'fee.reminded' },
    });
    expect(audit).toHaveLength(2);
    expect(audit.every((a) => a.source === 'background_job')).toBe(true);

    // Paid: no more reminders.
    const [row] = (await adminFees(d.name)).rows;
    await finance.post(`/admin/fees/${row.id}/received`).expect(200);
    expect(await auto.autoRemind(at(3), [d.userId])).toEqual({ reminded: 0 });
  });

  it('lets staff mark fees received and remind drivers once a day', async () => {
    const d = await driver();
    await trip(d, { daysAgo: 14 });
    await fees(d);
    const [row] = (await adminFees(d.name)).rows;

    await viewer.post(`/admin/fees/${row.id}/remind`).expect(403);
    const reminded = await finance.post(`/admin/fees/${row.id}/remind`).expect(200);
    expect(reminded.body.remindedAt).toBeDefined();
    expect((await finance.post(`/admin/fees/${row.id}/remind`).expect(409)).body.code).toBe(
      'REMINDED_TODAY',
    );
    const all = await finance.post('/admin/fees/remind-late').expect(200);
    expect(all.body.alreadyToday).toBeGreaterThanOrEqual(1);

    const got = await finance.post(`/admin/fees/${row.id}/received`).expect(200);
    expect(got.body).toMatchObject({
      status: 'received',
      paidBy: { kind: 'cash' },
      received: { by: 'Ama Finance' },
    });
    expect((await finance.post(`/admin/fees/${row.id}/received`).expect(409)).body).toMatchObject({
      code: 'ALREADY_RECEIVED',
      by: 'Ama Finance',
    });
    expect((await finance.post(`/admin/fees/${row.id}/remind`).expect(409)).body.code).toBe(
      'NOTHING_TO_REMIND',
    );
    expect((await fees(d)).overdue).toBe(false);
    expect((await online(d)).status).not.toBe(402);
    await d.as.post('/drivers/me/offline').expect(200);

    const audit = await ctx.prisma.auditEvent.findMany({
      where: { driverId: d.userId, action: { in: ['fee.received', 'fee.reminded'] } },
    });
    expect(audit.map((a) => a.action).sort()).toEqual(['fee.received', 'fee.reminded']);
    await finance.post('/admin/fees/TXD-999999/received').expect(404);

    // The driver's list: one reminder for the day, then "received" (D-056).
    const news = (await d.as.get('/drivers/me/notifications').expect(200)).body as {
      title: string;
      body: string;
      link: string | null;
    }[];
    expect(news.map((n) => n.title)).toEqual(['Fees received', 'Your TON X fees are late']);
    expect(news[1]).toMatchObject({
      body: `GH₵ 67.50 was due on ${new Date(`${row.dueOn}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}. Pay it to go online again. Reference ${row.id}.`,
      link: '/fees',
    });
    expect(news[0]).toMatchObject({
      body: `We received GH₵ 67.50 for ${row.id}. Thank you.`,
      link: '/earnings',
    });
  });

  it('refuses to delete a driver account while fees are owed', async () => {
    const d = await driver();
    await trip(d);
    const res = await d.as.delete('/drivers/me').expect(409);
    expect(res.body).toMatchObject({ code: 'FEES_OWED', amount: 67.5 });
  });

  it('lists the day of cash payments and lets staff mark one paid', async () => {
    const d = await driver(`=Ama Cash ${tag()}`);
    const both = await trip(d, { customerPaid: true });
    const driverOnly = await trip(d);
    const notPaid = await trip(d, { noPay: true });

    const list = await viewer
      .get('/admin/payments')
      .query({ day: today(), q: d.name.slice(1) })
      .expect(200);
    const byTrip = Object.fromEntries(
      (list.body.rows as { tripId: string; status: string }[]).map((r) => [r.tripId, r]),
    );
    expect(byTrip[both.tripId]).toMatchObject({ status: 'both', cash: 450, fee: 67.5 });
    expect(byTrip[driverOnly.tripId]).toMatchObject({ status: 'driver_only' });
    expect(byTrip[notPaid.tripId]).toMatchObject({ status: 'not_paid' });
    expect(list.body.summary.feePct).toBeGreaterThan(0);

    const filtered = await viewer
      .get('/admin/payments')
      .query({ day: today(), q: notPaid.tripId, status: 'not_paid' })
      .expect(200);
    expect(filtered.body.rows).toHaveLength(1);

    const mark = (tripId: string, how: string, who = finance) =>
      who.post(`/admin/payments/${tripId}/mark-paid`).send({ how });
    await mark(notPaid.tripId, 'Called the customer', viewer).expect(403);
    expect((await mark(notPaid.tripId, '   ').expect(422)).body.code).toBe('HOW_NEEDED');
    expect((await mark(both.tripId, 'Called').expect(409)).body.code).toBe('ALREADY_CONFIRMED');

    const done = await mark(notPaid.tripId, 'Called the customer').expect(200);
    expect(done.body).toMatchObject({
      status: 'checked',
      checked: { by: 'Ama Finance', how: 'Called the customer' },
    });
    const b = await ctx.prisma.booking.findUniqueOrThrow({
      where: { id: notPaid.id },
      include: { events: true },
    });
    expect(b.status).toBe('completed');
    expect(b.events.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['completed', 'cash_checked']),
    );
    // Completed by staff: its fee is owed like any other.
    expect((await fees(d)).amount).toBe(202.5);

    const csv = await viewer
      .get('/admin/payments.csv')
      .query({ day: today(), q: notPaid.tripId })
      .expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain(`${notPaid.tripId},"'${d.name}",450,67.5,`);
    expect(csv.text).toContain('Checked by admin,Ama Finance,Called the customer');

    const audit = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'payment.marked_paid', bookingId: notPaid.id },
    });
    expect(audit).toMatchObject({ reason: 'Called the customer', category: 'payment' });
  });
});
