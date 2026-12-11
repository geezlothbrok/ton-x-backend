import { randomBytes } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { registeredDriver } from '../setup/drivers.js';
import { uniquePhone } from '../setup/prisma.js';

let ipCount = 0;
const nextIp = () => `10.41.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const tag = () => randomBytes(3).toString('hex');
const key = () => `k_${randomBytes(9).toString('base64url')}`;

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const place = (title: string, coord: { latitude: number; longitude: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});

type Staff = Awaited<ReturnType<typeof staffSignIn>>;
interface Adjustment {
  id: string;
  kind: string;
  amount: number;
  reason: string;
  by: string;
  byId: string;
  at: string;
  status: string;
  decidedBy?: string;
}
type Texts = { events: { text: string }[] };
const texts = (body: unknown) => (body as Texts).events.map((e) => e.text);
interface TripMoney {
  fare: number;
  cashToCollect: number;
  feeDriverOwes: number;
  driverKeeps: number;
  adjustments: Adjustment[];
  limits: { discount: number; lower_fee: number; cash_refund: number };
  secondAdminOver: number;
}

/**
 * Staff discounts (D-033) and money changes on trips with a second admin's approval
 * (ARefund; D-029, D-032), with their effect on bookings and the weekly fees (D-055).
 */
describe('discounts and money changes (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let typeId: string;
  let support: Staff;
  let looker: Staff;
  let kojo: Staff;
  let esi: Staff;
  let kojoId: string;
  let esiId: string;
  let driver: { userId: string; vehicleId: string; as: SignedInUser['as'] };

  beforeAll(async () => {
    ctx = await createTestApp();
    const name = `Test money changes ${tag()}`;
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
    support = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        role: 'support',
        name: 'Esi Support',
        permissions: ['customers.view', 'customers.change'],
      }),
    );
    looker = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['customers.view', 'bookings.view'] }),
    );
    const k = await createStaff(ctx, {
      name: 'Kojo Appiah',
      permissions: ['bookings.view', 'bookings.adjust'],
    });
    const e = await createStaff(ctx, {
      name: 'Esi Nyarko',
      role: 'owner',
      permissions: ['bookings.view', 'bookings.adjust'],
    });
    kojoId = k.id;
    esiId = e.id;
    kojo = await staffSignIn(ctx, nextIp(), k);
    esi = await staffSignIn(ctx, nextIp(), e);

    // A registered driver, approved, driving a truck of this test's type.
    const reg = await registeredDriver(ctx, nextIp());
    const profile = await ctx.prisma.driverProfile.update({
      where: { userId: reg.driver.userId },
      data: { fullName: `Kofi Changes ${tag()}`, approval: 'approved', approvedAt: new Date() },
    });
    await ctx.prisma.vehicle.update({
      where: { id: profile.vehicleId! },
      data: { truckTypeId: typeId, capabilitiesVerifiedAt: new Date() },
    });
    driver = { userId: reg.driver.userId, vehicleId: profile.vehicleId!, as: reg.driver.as };
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /**
   * A trip saved straight to the database (the trip steps have their own tests), 15% fee.
   * Completed (or only delivered) today unless said.
   */
  async function trip(
    customerId: string,
    o: { fareP?: number; status?: 'completed' | 'delivered' | 'accepted' | 'cancelled' } = {},
  ) {
    const fareP = o.fareP ?? 45_000;
    const at = new Date(Date.now() - 60_000);
    const status = o.status ?? 'completed';
    const done = status === 'completed' || status === 'delivered';
    const b = await ctx.prisma.booking.create({
      data: {
        customerId,
        truckTypeId: typeId,
        status: status === 'cancelled' ? 'cancelled_by_customer' : status,
        goodsKind: 'spare_parts',
        weight: 'under_1t',
        helpers: 0,
        distanceM: 10_000,
        durationS: 1200,
        estimate: true,
        baseFareP: 10_000,
        distanceFareP: fareP - 10_000,
        helpersFareP: 0,
        subtotalP: fareP,
        totalP: fareP,
        feeBasisPoints: 1500,
        idempotencyKey: key(),
        requestHash: 'test',
        driverId: driver.userId,
        vehicleId: driver.vehicleId,
        acceptedAt: at,
        pinEnc: ctx.crypto.encrypt(Buffer.from('1234')),
        ...(status === 'cancelled' && { cancelledAt: at }),
        ...(done && {
          arrivedPickupAt: at,
          loadedAt: at,
          arrivedDropoffAt: at,
          deliveredAt: at,
          receivedBy: 'Receiver',
          signature: 'M1 1 L2 2',
        }),
        ...(status === 'completed' && { completedAt: at }),
        stops: {
          create: [
            {
              seq: 0,
              kind: 'pickup',
              title: 'Abossey Okai',
              subtitle: '',
              lat: 5.5568,
              lng: -0.2253,
            },
            {
              seq: 1,
              kind: 'dropoff',
              title: 'Community 1',
              subtitle: '',
              lat: 5.6698,
              lng: -0.0166,
            },
          ],
        },
      },
    });
    return `TX-${b.number}`;
  }

  const newCustomer = async (fullName = `Ama ${tag()}`) =>
    ctx.prisma.user.create({
      data: { phone: uniquePhone(), customer: { create: { fullName } } },
    });

  const money = async (id: string, as: Staff = kojo) =>
    ((await as.get(`/admin/bookings/${id}`).expect(200)).body as { money: TripMoney }).money;
  const adjust = (as: Staff, id: string, body: object) =>
    as.post(`/admin/bookings/${id}/adjustments`).send(body);
  const toApprove = async (as: Staff) =>
    (await as.get('/admin/overview/today').expect(200)).body.needs.moneyToApprove as number;
  const fees = async () =>
    (await driver.as.get('/drivers/me/fees').expect(200)).body as { amount: number };

  // ——— Staff discounts (D-033) ———

  describe('discounts on the customer page', () => {
    it('gives and removes discounts within the most off one trip, audited', async () => {
      const c = await newCustomer('Ama Owusu');
      const give = (body: object) => support.post(`/admin/customers/${c.id}/discounts`).send(body);

      const first = await give({ amount: 20, label: ' Welcome discount ' }).expect(200);
      expect(first.body).toMatchObject({
        id: c.id,
        maxDiscount: 500,
        discounts: [{ amount: 20, label: 'Welcome discount' }],
      });
      await give({ amount: 30, label: 'Sorry for the late truck' }).expect(200);

      expect((await give({ amount: 451, label: 'Too much' }).expect(422)).body).toEqual({
        code: 'TOO_MUCH',
        most: 450,
      });
      expect((await give({ amount: 10, label: '   ' }).expect(422)).body.code).toBe('LABEL_NEEDED');
      expect((await give({ amount: 10, label: 'x'.repeat(41) }).expect(422)).body.code).toBe(
        'LABEL_TOO_LONG',
      );
      expect((await give({ amount: 2.5, label: 'Half' }).expect(422)).body.code).toBe(
        'AMOUNT_INVALID',
      );
      expect((await give({ amount: 0, label: 'Zero' }).expect(422)).body.code).toBe(
        'AMOUNT_INVALID',
      );

      // The customer is told.
      const told = await ctx.prisma.notification.findMany({
        where: { userId: c.id, kind: 'discount_given' },
        orderBy: { createdAt: 'asc' },
      });
      expect(told.map((n) => n.title)).toEqual([
        'GH₵ 20 off your next trip',
        'GH₵ 30 off your next trip',
      ]);
      expect(told[1].body).toBe(
        'Sorry for the late truck. It comes off the price of your next booking.',
      );

      const shown = (await looker.get(`/admin/customers/${c.id}`).expect(200)).body as {
        discounts: { id: string; label: string }[];
      };
      expect(shown.discounts).toHaveLength(2);
      const welcome = shown.discounts.find((d) => d.label === 'Welcome discount')!;
      const removed = await support
        .delete(`/admin/customers/${c.id}/discounts/${welcome.id}`)
        .expect(200);
      expect(removed.body.discounts).toEqual([
        expect.objectContaining({ amount: 30, label: 'Sorry for the late truck' }),
      ]);
      // Removing again (someone else did it first) changes nothing.
      const again = await support
        .delete(`/admin/customers/${c.id}/discounts/${welcome.id}`)
        .expect(200);
      expect(again.body.discounts).toHaveLength(1);

      const records = await ctx.prisma.auditEvent.findMany({
        where: { customerId: c.id, action: { startsWith: 'customer.discount' } },
        orderBy: { seq: 'asc' },
      });
      expect(records.map((r) => r.action)).toEqual([
        'customer.discount_given',
        'customer.discount_given',
        'customer.discount_removed',
      ]);
      expect(records[1]).toMatchObject({ category: 'payment', source: 'admin_dashboard' });
      expect(records[1].changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: 'Off next trip', before: 'GH₵ 20', after: 'GH₵ 50' }),
        ]),
      );
    });

    it('needs customers.change; unknown customers are 404', async () => {
      const c = await newCustomer();
      const res = await looker
        .post(`/admin/customers/${c.id}/discounts`)
        .send({ amount: 5, label: 'x' })
        .expect(403);
      expect(res.body).toEqual({ code: 'NOT_ALLOWED' });
      await looker.delete(`/admin/customers/${c.id}/discounts/${c.id}`).expect(403);
      await support
        .post(`/admin/customers/00000000-0000-7000-8000-000000000000/discounts`)
        .send({ amount: 5, label: 'x' })
        .expect(404);
    });
  });

  // ——— The discount on the customer's next booking ———

  describe('on the next booking', () => {
    let customer: SignedInUser;

    beforeAll(async () => {
      customer = await phoneSignIn(ctx, nextIp(), 'customer');
      await ctx.prisma.customerProfile.update({
        where: { userId: customer.userId },
        data: { fullName: `Yaw ${tag()}` },
      });
    });

    const quote = async () =>
      (
        await customer.as
          .post('/quotes')
          .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 })
          .expect(200)
      ).body as {
        quoteId: string;
        prices: Record<string, { total: number }>;
        discount?: { amount: number; label: string };
      };
    const request = (q: Awaited<ReturnType<typeof quote>>, quotedTotal: number, over = {}) => ({
      quoteId: q.quoteId,
      truckTypeId: typeId,
      pickup: place('Abossey Okai', ABOSSEY),
      dropoff: place('Community 1', COMMUNITY_1),
      stops: [],
      goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
      when: { mode: 'now' },
      quotedTotal,
      ...over,
    });
    const book = (body: object) =>
      customer.as.post('/bookings').set('Idempotency-Key', key()).send(body);
    const give = (amount: number, label: string) =>
      support
        .post(`/admin/customers/${customer.userId}/discounts`)
        .send({ amount, label })
        .expect(200);
    const cancel = (id: string) => customer.as.post(`/bookings/${id}/cancel`).send({}).expect(200);

    it('shows on the quote, comes off the next booking once, and comes back on cancel', async () => {
      expect((await quote()).discount).toBeUndefined();
      await give(20, 'Sorry for the late truck');
      await give(15, 'Welcome discount');

      const q = await quote();
      expect(q.discount).toEqual({ amount: 35, label: '2 discounts' });
      const fare = q.prices[typeId].total;

      // The total without the discount is not what the server charges any more.
      const stale = await book(request(q, fare)).expect(409);
      expect(stale.body).toEqual({ code: 'PRICE_CHANGED', total: fare - 35 });

      const made = await book(request(q, fare - 35)).expect(201);
      const id = made.body.bookingId as string;
      const saved = await ctx.prisma.booking.findFirstOrThrow({
        where: { number: Number(id.slice(3)) },
      });
      expect(saved).toMatchObject({
        subtotalP: fare * 100,
        discountP: 3500,
        staffDiscountP: 3500,
        totalP: (fare - 35) * 100,
        promoId: null,
      });
      // Used: gone from the customer page and the next quote.
      expect(
        (await looker.get(`/admin/customers/${customer.userId}`).expect(200)).body.discounts,
      ).toEqual([]);
      expect((await quote()).discount).toBeUndefined();
      // The admin trip page: TON X pays it, so it comes off what the driver owes.
      const m = await money(id, looker);
      expect(m).toMatchObject({ fare, cashToCollect: fare - 35 });
      // The fee share is the one saved on the booking (other test files change the prices).
      const feeP = Math.round((fare * 100 * saved.feeBasisPoints) / 10_000);
      expect(m.feeDriverOwes).toBeCloseTo((feeP - 3500) / 100, 2);

      // The customer's trip shows the label once a driver has it.
      await ctx.prisma.booking.update({
        where: { id: saved.id },
        data: {
          status: 'accepted',
          driverId: driver.userId,
          vehicleId: driver.vehicleId,
          acceptedAt: new Date(),
          searchEndsAt: null,
          pinEnc: ctx.crypto.encrypt(Buffer.from('1234')),
        },
      });
      const shown = (await customer.as.get(`/trips/${id}`).expect(200)).body;
      expect(shown.price).toMatchObject({ discount: 35, discountLabel: '2 discounts' });
      expect(shown.price.promoCode).toBeUndefined();

      // Cancelled: the discounts are back for the next trip.
      await cancel(id);
      expect((await quote()).discount).toEqual({ amount: 35, label: '2 discounts' });

      const audit = await ctx.prisma.auditEvent.findFirst({
        where: { action: 'booking.created', bookingId: saved.id },
      });
      expect(audit?.changes).toEqual(
        expect.arrayContaining([expect.objectContaining({ label: 'Discount', after: 'GH₵ 35' })]),
      );
    });

    it('waits for a later trip when the customer uses a promo code (one at a time)', async () => {
      const code = `D${tag().toUpperCase()}`;
      const staff = await ctx.prisma.staff.findFirstOrThrow({ where: { id: kojoId } });
      await ctx.prisma.promo.create({
        data: {
          code,
          kind: 'cedis',
          amount: 10,
          worksOn: 'all',
          maxUses: 10,
          lastDay: new Date(Date.now() + 30 * 86_400_000),
          createdById: staff.id,
        },
      });
      const q = await quote();
      expect(q.discount?.amount).toBe(35);
      const fare = q.prices[typeId].total;
      const made = await book(request(q, fare - 10, { promoCode: code })).expect(201);
      const saved = await ctx.prisma.booking.findFirstOrThrow({
        where: { number: Number((made.body.bookingId as string).slice(3)) },
      });
      expect(saved).toMatchObject({ discountP: 1000, staffDiscountP: 0 });
      expect((await quote()).discount?.amount).toBe(35);
      await cancel(made.body.bookingId as string);
    });

    it('is used once when two bookings arrive at once', async () => {
      const q1 = await quote();
      const q2 = await quote();
      const fare = q1.prices[typeId].total;
      const [a, b] = await Promise.all([
        book(request(q1, fare - 35)),
        book(request(q2, fare - 35)),
      ]);
      const codes = [a.status, b.status].sort();
      expect(codes).toEqual([201, 409]);
      const lost = a.status === 409 ? a : b;
      expect(lost.body).toEqual({ code: 'PRICE_CHANGED', total: fare });
      const used = await ctx.prisma.customerDiscount.findMany({
        where: { customerId: customer.userId, usedOnId: { not: null } },
      });
      expect(new Set(used.map((d) => d.usedOnId)).size).toBe(1);
      expect(used).toHaveLength(2);
    });

    it('never takes the total below zero', async () => {
      const other = await phoneSignIn(ctx, nextIp(), 'customer');
      await support
        .post(`/admin/customers/${other.userId}/discounts`)
        .send({ amount: 500, label: 'Big apology' })
        .expect(200);
      const q = (
        await other.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 }).expect(200)
      ).body as { quoteId: string; prices: Record<string, { total: number }> };
      const fare = q.prices[typeId].total;
      expect(fare).toBeLessThan(500);
      const made = await other.as
        .post('/bookings')
        .set('Idempotency-Key', key())
        .send({ ...request(q as never, 0), quoteId: q.quoteId })
        .expect(201);
      const saved = await ctx.prisma.booking.findFirstOrThrow({
        where: { number: Number((made.body.bookingId as string).slice(3)) },
      });
      expect(saved).toMatchObject({ totalP: 0, discountP: fare * 100, staffDiscountP: fare * 100 });
    });
  });

  // ——— Money changes on a trip (ARefund, D-029, D-032) ———

  describe('money changes on a trip', () => {
    it('lowers the driver fee at once, on the trip and on the weekly statement', async () => {
      const c = await newCustomer();
      const before = await fees();
      const id = await trip(c.id);
      expect((await fees()).amount).toBeCloseTo(before.amount + 67.5, 2);
      const m0 = await money(id);
      expect(m0).toMatchObject({
        feeDriverOwes: 67.5,
        driverKeeps: 382.5,
        limits: { discount: 450, lower_fee: 67.5, cash_refund: 450 },
        // Settings "Second admin needed over" (starting value).
        secondAdminOver: 500,
      });

      const res = await adjust(kojo, id, {
        kind: 'lower_fee',
        amount: 20,
        reason: 'Waited two hours at the port',
      }).expect(200);
      expect(res.body).toMatchObject({
        kind: 'lower_fee',
        amount: 20,
        reason: 'Waited two hours at the port',
        by: 'Kojo Appiah',
        byId: kojoId,
        status: 'done',
      });
      const m = await money(id);
      expect(m).toMatchObject({ feeDriverOwes: 47.5, driverKeeps: 402.5, cashToCollect: 450 });
      expect(m.limits.lower_fee).toBe(47.5);
      expect(m.adjustments).toHaveLength(1);

      // The driver's week is lower by the same amount, and counted once.
      expect((await fees()).amount).toBeCloseTo(before.amount + 47.5, 2);
      expect((await fees()).amount).toBeCloseTo(before.amount + 47.5, 2);
      const a = await ctx.prisma.bookingAdjustment.findUniqueOrThrow({
        where: { id: res.body.id },
      });
      const b = await ctx.prisma.booking.findFirstOrThrow({
        where: { number: Number(id.slice(3)) },
      });
      expect(a.feeStatementId).toBe(b.feeStatementId);

      const page = (await kojo.get(`/admin/bookings/${id}`).expect(200)).body;
      expect(texts(page)).toContain('Kojo Appiah lowered the driver fee by GH₵ 20');

      // The driver is told (essential), once, and the tap opens Fees.
      const told = await ctx.prisma.notification.findMany({
        where: { userId: driver.userId, kind: 'fee_lowered', dedupeKey: `fee_lowered:${a.id}` },
      });
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({
        topic: 'essential',
        title: `Lower fee on trip ${id}`,
        body: `Our team took GH₵ 20 off the TON X fee you owe for trip ${id}. Your fees show the new amount.`,
        link: { pathname: '/fees' },
        tripRef: id,
      });
      expect(
        (await driver.as.get('/drivers/me/notifications').expect(200)).body as { link: string }[],
      ).toContainEqual(
        expect.objectContaining({ title: `Lower fee on trip ${id}`, link: '/fees' }),
      );
      const audit = await ctx.prisma.auditEvent.findFirst({
        where: { action: 'booking.adjusted', bookingId: b.id },
      });
      expect(audit).toMatchObject({
        category: 'payment',
        reason: 'Waited two hours at the port',
        staffId: kojoId,
        driverId: driver.userId,
      });
    });

    it('puts a lower fee on the current week when the trip’s week was already paid', async () => {
      const c = await newCustomer();
      const id = await trip(c.id);
      const due = await fees();
      // The driver reports paying everything owed: those statements are frozen.
      await driver.as
        .post('/drivers/me/fees/payments')
        .send({
          transactionId: `MM${tag().toUpperCase()}${tag().toUpperCase()}`,
          amount: due.amount,
        })
        .expect(200);
      expect((await fees()).amount).toBe(0);
      const b = await ctx.prisma.booking.findFirstOrThrow({
        where: { number: Number(id.slice(3)) },
      });
      const paid = await ctx.prisma.driverFeeStatement.findUniqueOrThrow({
        where: { id: b.feeStatementId! },
      });

      const res = await adjust(kojo, id, {
        kind: 'lower_fee',
        amount: 10,
        reason: 'Road closed, long detour',
      }).expect(200);
      // Owed now: nothing (a credit of GH₵ 10 waits on the current week).
      expect((await fees()).amount).toBe(0);
      const a = await ctx.prisma.bookingAdjustment.findUniqueOrThrow({
        where: { id: res.body.id },
      });
      expect(a.feeStatementId).not.toBeNull();
      expect(a.feeStatementId).not.toBe(paid.id);
      const credit = await ctx.prisma.driverFeeStatement.findUniqueOrThrow({
        where: { id: a.feeStatementId! },
      });
      expect(credit.amountP).toBe(-1000);
      // The paid week is untouched.
      const still = await ctx.prisma.driverFeeStatement.findUniqueOrThrow({
        where: { id: paid.id },
      });
      expect(still.amountP).toBe(paid.amountP);

      // The next trip this week uses the credit.
      await trip(c.id);
      expect((await fees()).amount).toBeCloseTo(57.5, 2);
    });

    it('gives a discount on the next trip from a trip page', async () => {
      const c = await newCustomer();
      const id = await trip(c.id, { status: 'accepted' });
      const m = await money(id);
      expect(m.limits).toEqual({ discount: 450, lower_fee: 0, cash_refund: 0 });
      await adjust(kojo, id, {
        kind: 'discount',
        amount: 25,
        reason: 'Truck came an hour late',
      }).expect(200);
      const shown = (await looker.get(`/admin/customers/${c.id}`).expect(200)).body;
      expect(shown.discounts).toEqual([
        expect.objectContaining({ amount: 25, label: 'Truck came an hour late' }),
      ]);
      // The trip's own money is unchanged.
      expect(await money(id)).toMatchObject({ cashToCollect: 450, feeDriverOwes: 67.5 });
      // Nothing to refund or lower before delivery.
      const refund = await adjust(kojo, id, {
        kind: 'cash_refund',
        amount: 5,
        reason: 'x',
      }).expect(422);
      expect(refund.body).toEqual({ code: 'TOO_MUCH', max: 0 });
    });

    it('refuses bad amounts, no reason, too much and cancelled trips', async () => {
      const c = await newCustomer();
      const id = await trip(c.id);
      const no = async (body: object, status: number) =>
        (await adjust(kojo, id, body).expect(status)).body as unknown;
      expect(await no({ kind: 'lower_fee', amount: 0, reason: 'x' }, 422)).toEqual({
        code: 'AMOUNT_INVALID',
      });
      expect(await no({ kind: 'lower_fee', amount: 1.555, reason: 'x' }, 422)).toEqual({
        code: 'AMOUNT_INVALID',
      });
      expect(await no({ kind: 'lower_fee', amount: 5, reason: '  ' }, 422)).toEqual({
        code: 'REASON_NEEDED',
      });
      expect(await no({ kind: 'lower_fee', amount: 67.51, reason: 'x' }, 422)).toEqual({
        code: 'TOO_MUCH',
        max: 67.5,
      });
      expect(await no({ kind: 'cash_refund', amount: 450.01, reason: 'x' }, 422)).toEqual({
        code: 'TOO_MUCH',
        max: 450,
      });
      await adjust(kojo, 'TX-1', { kind: 'lower_fee', amount: 5, reason: 'x' }).expect(404);
      const gone = await trip(c.id, { status: 'cancelled' });
      expect(
        (await adjust(kojo, gone, { kind: 'discount', amount: 5, reason: 'x' }).expect(409)).body,
      ).toEqual({ code: 'TRIP_CANCELLED' });
      expect((await money(gone)).limits).toEqual({ discount: 0, lower_fee: 0, cash_refund: 0 });
    });

    it('needs bookings.adjust to change, approve or decline, and records the refusal', async () => {
      const c = await newCustomer();
      const id = await trip(c.id);
      const res = await adjust(looker, id, { kind: 'lower_fee', amount: 5, reason: 'x' }).expect(
        403,
      );
      expect(res.body).toEqual({ code: 'NOT_ALLOWED' });
      const fake = '00000000-0000-7000-8000-000000000000';
      await looker.post(`/admin/bookings/${id}/adjustments/${fake}/approve`).expect(403);
      await looker.post(`/admin/bookings/${id}/adjustments/${fake}/decline`).expect(403);
      const denied = await ctx.prisma.auditEvent.findFirst({
        where: { action: 'access.denied', reason: 'Needs bookings.adjust' },
      });
      expect(denied).not.toBeNull();
      await kojo.post(`/admin/bookings/${id}/adjustments/${fake}/approve`).expect(404);
    });

    it('waits for a different admin over GH₵ 500, then approves once', async () => {
      const c = await newCustomer();
      // GH₵ 4,500 fare: GH₵ 675 fee owed.
      const id = await trip(c.id, { fareP: 450_000 });
      const kojoBefore = await toApprove(kojo);
      const esiBefore = await toApprove(esi);

      const asked = await adjust(kojo, id, {
        kind: 'lower_fee',
        amount: 600,
        reason: 'Truck broke down; driver paid the tow',
      }).expect(200);
      expect(asked.body).toMatchObject({ status: 'waiting_approval', amount: 600, byId: kojoId });
      const a = asked.body as Adjustment;

      // Nothing changed yet; the limit leaves room only for the rest.
      const m = await money(id);
      expect(m).toMatchObject({ feeDriverOwes: 675, driverKeeps: 3825 });
      expect(m.limits.lower_fee).toBe(75);
      const b = await ctx.prisma.booking.findFirstOrThrow({
        where: { number: Number(id.slice(3)) },
      });
      expect(b.feeReliefP).toBe(0);

      // Bookings "money=waiting" and the overview (not counting the asker's own).
      const list = (
        await kojo.get(`/admin/bookings?money=waiting&period=today&q=${id}`).expect(200)
      ).body;
      expect((list as { rows: { id: string }[] }).rows.map((r) => r.id)).toEqual([id]);
      expect(await toApprove(kojo)).toBe(kojoBefore);
      expect(await toApprove(esi)).toBe(esiBefore + 1);

      // Nobody is told about a change that is only waiting.
      expect(
        await ctx.prisma.notification.count({ where: { dedupeKey: `fee_lowered:${a.id}` } }),
      ).toBe(0);

      // The person who asked cannot approve or decline it.
      const self = await kojo.post(`/admin/bookings/${id}/adjustments/${a.id}/approve`).expect(403);
      expect(self.body).toEqual({ code: 'SAME_PERSON' });
      await kojo.post(`/admin/bookings/${id}/adjustments/${a.id}/decline`).expect(403);

      const ok = await esi.post(`/admin/bookings/${id}/adjustments/${a.id}/approve`).expect(200);
      expect(ok.body.money).toMatchObject({ feeDriverOwes: 75, driverKeeps: 4425 });
      expect(ok.body.money.adjustments).toEqual([
        expect.objectContaining({ id: a.id, status: 'done', decidedBy: 'Esi Nyarko' }),
      ]);
      expect(texts(ok.body)).toEqual(
        expect.arrayContaining([
          'Kojo Appiah asked for a GH₵ 600 change (lower driver fee); waiting for a second admin',
          'Esi Nyarko approved: Kojo Appiah lowered the driver fee by GH₵ 600',
        ]),
      );
      expect(await toApprove(esi)).toBe(esiBefore);
      // Once approved, the driver hears it, once.
      expect(
        await ctx.prisma.notification.count({
          where: { userId: driver.userId, dedupeKey: `fee_lowered:${a.id}` },
        }),
      ).toBe(1);

      // Deciding again: 409, whichever way.
      expect(
        (await esi.post(`/admin/bookings/${id}/adjustments/${a.id}/approve`).expect(409)).body,
      ).toEqual({ code: 'ALREADY_DECIDED' });
      await esi.post(`/admin/bookings/${id}/adjustments/${a.id}/decline`).expect(409);

      // Two approvals at once: one wins.
      const again = (
        await adjust(kojo, id, { kind: 'cash_refund', amount: 700, reason: 'Goods broken' }).expect(
          200,
        )
      ).body as Adjustment;
      const both = await Promise.all([
        esi.post(`/admin/bookings/${id}/adjustments/${again.id}/approve`),
        esi.post(`/admin/bookings/${id}/adjustments/${again.id}/decline`),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);

      const records = await ctx.prisma.auditEvent.findMany({
        where: { bookingId: b.id, action: { startsWith: 'booking.adjust' } },
        orderBy: { seq: 'asc' },
      });
      expect(records.map((r) => r.action)).toEqual([
        'booking.adjustment_requested',
        'booking.adjustment_approved',
        'booking.adjustment_requested',
        expect.stringMatching(/^booking\.adjustment_(approved|declined)$/),
      ]);
      expect(records[1]).toMatchObject({ staffId: kojoId, actorId: esiId, category: 'payment' });
    });

    it('tells the customer about a cash refund, once, and opens the trip', async () => {
      const c = await newCustomer();
      const id = await trip(c.id);
      const res = await adjust(kojo, id, {
        kind: 'cash_refund',
        amount: 50,
        reason: 'One box arrived broken',
      }).expect(200);
      expect(res.body).toMatchObject({ status: 'done' });
      const told = await ctx.prisma.notification.findMany({
        where: { userId: c.id, app: 'customer' },
        include: { deliveries: true },
      });
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({
        kind: 'cash_refund',
        topic: 'essential',
        title: 'Cash refund of GH₵ 50',
        body: `For trip ${id}. You can collect it at the TON X office. Ask TON X support if you have questions.`,
        link: { pathname: '/trips/[id]', params: { id } },
        dedupeKey: `cash_refund:${res.body.id}`,
      });
      // The reason staff wrote stays inside.
      expect(told[0].body).not.toContain('broken');
      expect(told[0].deliveries.map((d) => d.channel)).toEqual(['push']);
      expect(told[0].deliveries[0].lastError).not.toBe('turned_off');
    });

    it('changes nothing when declined', async () => {
      const c = await newCustomer();
      const id = await trip(c.id, { fareP: 90_000 });
      const asked = (
        await adjust(kojo, id, {
          kind: 'cash_refund',
          amount: 650,
          reason: 'Customer charged twice',
        }).expect(200)
      ).body as Adjustment;
      const res = await esi
        .post(`/admin/bookings/${id}/adjustments/${asked.id}/decline`)
        .expect(200);
      expect(res.body.money).toMatchObject({ cashToCollect: 900, feeDriverOwes: 135 });
      expect(res.body.money.adjustments).toEqual([
        expect.objectContaining({ status: 'declined', decidedBy: 'Esi Nyarko' }),
      ]);
      expect(res.body.money.limits.cash_refund).toBe(900);
      expect(texts(res.body)).toContain('Esi Nyarko declined the GH₵ 650 change; nothing changed');
      // A declined refund is never announced.
      expect(await ctx.prisma.notification.count({ where: { userId: c.id } })).toBe(0);
      const record = await ctx.prisma.auditEvent.findFirst({
        where: { action: 'booking.adjustment_declined', correlationId: asked.id },
      });
      expect(record).toMatchObject({
        actorId: esiId,
        staffId: kojoId,
        reason: 'Customer charged twice',
      });
    });
  });

  // ——— The admin customer page's figures (D-065 follow-up) ———

  describe('the customer page figures', () => {
    it('counts completed trips, what was paid on them, and the drivers’ rating', async () => {
      const c = await newCustomer(`Abena ${tag()}`);
      const first = await trip(c.id, { fareP: 30_000 });
      const second = await trip(c.id, { fareP: 45_050 });
      const waiting = await trip(c.id, { status: 'delivered' });
      const gone = await trip(c.id, { status: 'cancelled' });
      const numberOf = (id: string) => Number(id.slice(3));
      const ids = await ctx.prisma.booking.findMany({
        where: { number: { in: [first, second, waiting].map(numberOf) } },
        orderBy: { number: 'asc' },
        select: { id: true },
      });
      const rate = (bookingId: string, stars: number, review: 'none' | 'hidden' = 'none') =>
        ctx.prisma.rating.create({
          data: {
            bookingId,
            direction: 'driver_to_customer',
            reviewerId: driver.userId,
            revieweeId: c.id,
            stars,
            review,
            // A written review has text; a rating without one has none (database rule).
            comment: review === 'none' ? '' : 'Shouted at the driver',
          },
        });
      await rate(ids[0].id, 5);
      await rate(ids[1].id, 4);
      // A review a moderator hid leaves the score (D-060).
      await rate(ids[2].id, 1, 'hidden');
      // A rating the customer gave the driver is not theirs.
      await ctx.prisma.rating.create({
        data: {
          bookingId: ids[0].id,
          direction: 'customer_to_driver',
          reviewerId: c.id,
          revieweeId: driver.userId,
          stars: 1,
        },
      });

      const page = (await looker.get(`/admin/customers/${c.id}`).expect(200)).body;
      expect(page).toMatchObject({
        spent: 750.5,
        rating: { score: 4.5, count: 2 },
        firstTripAt: expect.any(String),
        trips: { total: 4, cancelled: 1, completed: 2 },
      });
      const rows = page.trips.rows as { id: string; fare: number; cancelled: boolean }[];
      expect(rows.map((r) => r.id)).toEqual([gone, waiting, second, first]);
      expect(rows[0]).toMatchObject({ fare: 0, cancelled: true });
      expect(rows[3]).toEqual({
        id: first,
        route: 'Abossey Okai to Community 1',
        truck: expect.stringContaining('Test money changes'),
        createdAt: expect.any(String),
        fare: 300,
        cancelled: false,
      });
      // "Show more": the page asks for more rows.
      const two = (await looker.get(`/admin/customers/${c.id}?tripLimit=2`).expect(200)).body;
      expect(two.trips.rows).toHaveLength(2);
      expect(two.trips.total).toBe(4);
      await looker.get(`/admin/customers/${c.id}?tripLimit=0`).expect(400);

      // The list agrees with the page.
      const name = encodeURIComponent(page.name as string);
      const list = (await looker.get(`/admin/customers?q=${name}`).expect(200)).body as {
        rows: { id: string; trips: number; spent: number; lastTripAt?: string }[];
      };
      expect(list.rows.find((r) => r.id === c.id)).toMatchObject({
        trips: 2,
        spent: 750.5,
        lastTripAt: expect.any(String),
      });
    });
  });

  // ——— Deleting the account (D-065 follow-up) ———

  describe('deleting the customer account', () => {
    it('closes the customer’s open discounts; used ones stay with their trips', async () => {
      const me = await phoneSignIn(ctx, nextIp(), 'customer');
      await support
        .post(`/admin/customers/${me.userId}/discounts`)
        .send({ amount: 40, label: 'Welcome discount' })
        .expect(200);
      const { givenById: staffId } = await ctx.prisma.customerDiscount.findFirstOrThrow({
        where: { customerId: me.userId },
      });
      // One used on a booking not picked up yet (cancelled by the deletion), one on a past trip.
      const soon = await trip(me.userId, { status: 'accepted' });
      const past = await trip(me.userId);
      const bookingOf = async (id: string) =>
        (await ctx.prisma.booking.findFirstOrThrow({ where: { number: Number(id.slice(3)) } })).id;
      const onSoon = await ctx.prisma.customerDiscount.create({
        data: {
          customerId: me.userId,
          amountP: 1000,
          label: 'On the next booking',
          givenById: staffId,
          usedOnId: await bookingOf(soon),
          usedAt: new Date(),
        },
      });
      const onPast = await ctx.prisma.customerDiscount.create({
        data: {
          customerId: me.userId,
          amountP: 500,
          label: 'Used',
          givenById: staffId,
          usedOnId: await bookingOf(past),
          usedAt: new Date(),
        },
      });

      await me.as.delete('/customers/me').expect(200);

      const after = await ctx.prisma.customerDiscount.findMany({
        where: { customerId: me.userId },
        orderBy: { createdAt: 'asc' },
      });
      expect(after).toHaveLength(3);
      const open = after.find((d) => d.label === 'Welcome discount')!;
      expect(open.removedAt).not.toBeNull();
      expect(open.removedById).toBeNull();
      const soonNow = after.find((d) => d.id === onSoon.id)!;
      expect(soonNow).toMatchObject({ usedOnId: null, removedById: null });
      expect(soonNow.removedAt).not.toBeNull();
      expect(after.find((d) => d.id === onPast.id)).toMatchObject({
        usedOnId: onPast.usedOnId,
        removedAt: null,
      });
      expect(
        await ctx.prisma.customerDiscount.count({
          where: { customerId: me.userId, usedOnId: null, removedAt: null },
        }),
      ).toBe(0);
    });
  });
});
