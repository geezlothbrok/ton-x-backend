import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { FeesLedger } from '../../src/money/fees-ledger.service.js';
import { feeP } from '../../src/money/ledger.rules.js';
import { localPhone, money } from '../../src/notifications/notification.rules.js';
import { SettingsService } from '../../src/settings/settings.service.js';
import { createTestApp } from '../setup/app.js';
import { eventually } from '../setup/wait.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const KM = 0.009;
const north = (km: number) => ({
  latitude: ABOSSEY.latitude + km * KM,
  longitude: ABOSSEY.longitude,
});
const place = (title: string, coord: { latitude: number; longitude: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});
const key = () => `k_${randomBytes(9).toString('base64url')}`;
const point = (c: { latitude: number; longitude: number }, agoSec = 0) => ({
  latitude: c.latitude,
  longitude: c.longitude,
  accuracy: 10,
  heading: 97,
  speed: 5,
  at: new Date(Date.now() - agoSec * 1000).toISOString(),
});
let ipCount = 0;
const nextIp = () => `10.71.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
let opCount = 0;
const meta = (extra: object = {}) => ({
  opId: `stt-${Date.now().toString(36)}-${opCount++}`,
  at: new Date().toISOString(),
  ...extra,
});
const photo = (kind: 'loading_on_truck' | 'loading_tied_down' | 'delivery') => {
  const bytes = randomBytes(1024);
  return {
    id: `ev-stt-${randomBytes(4).toString('hex')}`,
    kind,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    takenAt: new Date().toISOString(),
    bytes: bytes.length,
  };
};
const numberOf = (id: string) => Number(id.slice(3));
type Staff = Awaited<ReturnType<typeof staffSignIn>>;
const texts = (body: unknown) => (body as { events: { text: string }[] }).events.map((e) => e.text);

/**
 * Staff tools on the trip page and the receiver's tracking link (D-053 follow-ups): closing
 * a trip that waits for its cash (paid, not paid), staff cancel in each state, and the
 * public tracking page.
 */
describe('staff trip tools and the tracking link (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let dispatcher: Staff;
  let finance: Staff;
  let viewer: Staff;
  let dispatcherId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    const d = await createStaff(ctx, {
      name: 'Kojo Dispatch',
      permissions: ['bookings.view', 'bookings.assign'],
    });
    dispatcherId = d.id;
    dispatcher = await staffSignIn(ctx, nextIp(), d);
    finance = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        name: 'Efua Finance',
        role: 'finance',
        permissions: ['bookings.view', 'payments.view', 'payments.change'],
      }),
    );
    viewer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['bookings.view', 'payments.view'] }),
    );
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const name = `Test tools ${randomBytes(3).toString('hex')}`;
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
    return t.id;
  }

  async function driver(typeId: string, fullName: string) {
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
        cargoTypes: ['general', 'building'],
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
        longTrips: true,
        journeys: {
          create: {
            maxDistanceKm: null,
            maxHours: 8,
            journeyTypes: ['local', 'intercity'],
            regions: ['Greater Accra'],
            routes: '',
          },
        },
      },
    });
    return { ...d, plate };
  }

  async function book(
    who: SignedInUser,
    typeId: string,
    o: { promoCode?: string; off?: number } = {},
  ) {
    const q = (
      await who.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 }).expect(200)
    ).body as { quoteId: string; prices: Record<string, { total: number }> };
    const res = await who.as
      .post('/bookings')
      .set('Idempotency-Key', key())
      .send({
        quoteId: q.quoteId,
        truckTypeId: typeId,
        pickup: place('Abossey Okai', ABOSSEY),
        dropoff: place('Community 1', COMMUNITY_1),
        stops: [],
        goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
        when: { mode: 'now' },
        ...(o.promoCode && { promoCode: o.promoCode }),
        quotedTotal: q.prices[typeId].total - (o.off ?? 0),
      });
    expect(res.status).toBe(201);
    return res.body.bookingId as string;
  }

  /** A customer, a driver 500 m from the pickup and online; the load booked and offered. */
  async function offered(name: string) {
    const type = await truckType();
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    await ctx.prisma.customerProfile.update({
      where: { userId: customer.userId },
      data: { fullName: 'Ama Owusu' },
    });
    const d = await driver(type, name);
    await d.as
      .post('/drivers/me/online')
      .send({ position: point(north(0.5), 5) })
      .expect(200);
    const id = await book(customer, type);
    const offer = (await d.as.get('/drivers/me/offer').expect(200)).body as { id: string };
    expect(offer.id).toBeTruthy();
    return { type, customer, d, id, offerId: offer.id };
  }

  async function accepted(name: string) {
    const t = await offered(name);
    await t.d.as.post(`/offers/${t.offerId}/accept`).expect(200);
    return t;
  }

  async function atPickup(d: SignedInUser) {
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(ABOSSEY)] })
      .expect(200);
    await d.as.post('/drivers/me/trip/arrive').send(meta()).expect(200);
  }

  async function loaded(d: SignedInUser, customer: SignedInUser, id: string) {
    await atPickup(d);
    const pin = (await customer.as.get(`/trips/${id}`).expect(200)).body.pin as string;
    await d.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin, photos: [photo('loading_on_truck'), photo('loading_tied_down')] }))
      .expect(200);
  }

  /** Driven through the real steps to "delivered": the driver now waits for the cash. */
  async function delivered(name: string) {
    const t = await accepted(name);
    await loaded(t.d, t.customer, t.id);
    await t.d.as
      .post('/drivers/me/trip/arrive')
      .send(meta({ queued: true, position: { ...COMMUNITY_1, accuracy: 10 } }))
      .expect(200);
    const res = await t.d.as
      .post('/drivers/me/trip/deliver')
      .send(meta({ receivedBy: 'Yaw Mensah', photo: photo('delivery'), signature: 'M1 1 L2 2' }))
      .expect(200);
    expect(res.body.status).toBe('collect');
    return t;
  }

  const row = (id: string) =>
    ctx.prisma.booking.findUniqueOrThrow({ where: { number: numberOf(id) } });
  const audits = (bookingId: string, action: string) =>
    ctx.prisma.auditEvent.findMany({ where: { resourceId: bookingId, action } });
  const notes = (userId: string, kind: string) =>
    ctx.prisma.notification.findMany({ where: { userId, kind: kind as never } });

  // ——— Close a trip that waits for its cash ———

  describe('closing an unpaid trip', () => {
    it('needs "Record cash payments" and a reason, and only for delivered trips', async () => {
      const t = await accepted('Driver Close Rules');
      await dispatcher
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'paid', reason: 'Called the customer' })
        .expect(403);
      await viewer
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'paid', reason: 'Called the customer' })
        .expect(403);
      await finance
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'paid', reason: '' })
        .expect(400);
      await finance
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'paid', reason: 'Called the customer' })
        .expect(409, { code: 'NOT_DELIVERED' });
      await finance
        .post('/admin/bookings/TX-1/close')
        .send({ outcome: 'paid', reason: 'Called the customer' })
        .expect(404);
    });

    it('as paid: completes the trip, frees the driver, and the fee goes on their week', async () => {
      const t = await delivered('Driver Close Paid');
      const before = await finance.get(`/admin/bookings/${t.id}`).expect(200);
      expect(before.body).toMatchObject({ status: 'delivered', closable: true });
      expect(before.body.cancellable).toBeUndefined();
      // Delivered still holds the driver (D-053).
      expect((await t.d.as.get('/drivers/me/trip').expect(200)).body.status).toBe('collect');

      const closed = await finance
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'paid', reason: 'Customer paid at the gate; driver confirmed by phone' })
        .expect(200);
      expect(closed.body.closable).toBeUndefined();
      expect(texts(closed.body)).toEqual(
        expect.arrayContaining([
          'Efua Finance recorded the cash; trip completed',
          'Cash checked by Efua Finance: Customer paid at the gate; driver confirmed by phone',
        ]),
      );
      const b = await row(t.id);
      expect(b).toMatchObject({
        status: 'completed',
        cashCheckedHow: 'Customer paid at the gate; driver confirmed by phone',
      });
      expect(b.completedAt).toBeInstanceOf(Date);
      expect(b.driverClosedAt).toBeInstanceOf(Date);

      // The same request again changes nothing.
      await finance
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'paid', reason: 'Again' })
        .expect(200);
      expect(await audits(b.id, 'booking.closed')).toHaveLength(1);
      await finance
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'unpaid', reason: 'Changed my mind' })
        .expect(409, { code: 'ALREADY_PAID' });

      // The driver is free: the trip left their phone, and the next load is offered to them.
      expect((await t.d.as.get('/drivers/me/trip').expect(200)).text).toBe('');
      const [told] = await notes(t.d.userId, 'trip_closed');
      expect(told).toMatchObject({
        title: `Trip ${t.id} is closed`,
        body: 'Our team recorded the cash. You can take new loads.',
      });
      // Closed as paid: nothing to tell the customer.
      expect(await notes(t.customer.userId, 'trip_unpaid')).toEqual([]);
      await t.d.as
        .post('/drivers/me/location')
        .send({ points: [point(COMMUNITY_1)] })
        .expect(200);
      const other = await phoneSignIn(ctx, nextIp(), 'customer');
      await book(other, t.type);
      const offer = await eventually(() =>
        ctx.prisma.bookingOffer.findFirst({ where: { driverId: t.d.userId, status: 'pending' } }),
      );
      expect(offer).not.toBeNull();

      // Ledger: on the driver's open week, owing our fee less the promo discount (none).
      await ctx.app.get(FeesLedger).sync(t.d.userId);
      const onWeek = await row(t.id);
      expect(onWeek.feeStatementId).not.toBeNull();
      const week = await ctx.prisma.driverFeeStatement.findUniqueOrThrow({
        where: { id: onWeek.feeStatementId! },
      });
      expect(week).toMatchObject({ trips: 1, cashP: b.totalP, amountP: feeP(b) - b.discountP });

      // Audited as a payment record.
      const [record] = await audits(b.id, 'booking.closed');
      expect(record).toMatchObject({
        category: 'payment',
        actorType: 'admin',
        reason: 'Customer paid at the gate; driver confirmed by phone',
      });
      expect(record.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: 'Trip', before: 'Delivered', after: 'Completed' }),
        ]),
      );
    });

    it('as not paid: disputed, no fee, the driver is free; paying later completes it', async () => {
      const t = await delivered('Driver Close Unpaid');
      await t.d.as.post('/drivers/me/trip/no-pay').send({ reason: 'no_cash' }).expect(200);
      const closed = await finance
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'unpaid', reason: 'Customer refuses to pay; sent to support' })
        .expect(200);
      expect(closed.body).toMatchObject({
        status: 'delivered',
        unpaid: true,
        closable: true,
        money: { feeDriverOwes: 0, driverKeeps: 0, limits: { lower_fee: 0, cash_refund: 0 } },
      });
      expect(texts(closed.body)).toContain(
        'Closed as not paid by Efua Finance: Customer refuses to pay; sent to support',
      );
      const b = await row(t.id);
      expect(b.status).toBe('disputed');
      const [event] = await ctx.prisma.bookingEvent.findMany({
        where: { bookingId: b.id, kind: 'closed_unpaid' },
      });
      expect(event.data).toMatchObject({ owedP: b.totalP });

      // Twice is safe.
      await finance
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'unpaid', reason: 'Again' })
        .expect(200);
      expect(await audits(b.id, 'booking.closed')).toHaveLength(1);

      // The driver is free and owes nothing on it.
      expect((await t.d.as.get('/drivers/me/trip').expect(200)).text).toBe('');
      const [told] = await notes(t.d.userId, 'trip_closed');
      expect(told.body).toContain('not paid');

      // The customer is told what they owe and how to sort it out, once; never the reason.
      const owed = await notes(t.customer.userId, 'trip_unpaid');
      expect(owed).toHaveLength(1);
      const { supportPhone } = await ctx.app.get(SettingsService).current();
      expect(owed[0]).toMatchObject({
        app: 'customer',
        topic: 'essential',
        title: `Trip ${t.id} is not paid yet`,
        body: `Our records show ${money(b.totalP / 100)} still to pay for this trip. ${
          supportPhone
            ? `Please call TON X support on ${localPhone(supportPhone)}`
            : 'Please message TON X support in Help'
        } to pay it, or to tell us if this is a mistake.`,
        link: { pathname: '/help/chat' },
        tripRef: t.id,
      });
      expect(owed[0].body).not.toContain('refuses');
      const shown = (await t.customer.as.get('/customers/me/notifications').expect(200)).body as {
        title: string;
        link: unknown;
      }[];
      expect(shown).toContainEqual(
        expect.objectContaining({
          title: `Trip ${t.id} is not paid yet`,
          link: { pathname: '/help/chat' },
        }),
      );
      await ctx.app.get(FeesLedger).sync(t.d.userId);
      expect((await row(t.id)).feeStatementId).toBeNull();
      const past = (await t.d.as.get('/drivers/me/trips').expect(200)).body as {
        id: string;
        status: string;
        fee: number;
      }[];
      expect(past.find((p) => p.id === t.id)).toMatchObject({ status: 'unpaid', fee: 0 });

      // Payments lists it as not paid on its delivery day.
      const day = b.deliveredAt!.toISOString().slice(0, 10);
      const pay = await finance.get(`/admin/payments?day=${day}&q=${t.id}`).expect(200);
      expect(pay.body.rows).toEqual([
        expect.objectContaining({ tripId: t.id, status: 'not_paid' }),
      ]);

      // The customer sees the delivered trip and may still say they paid.
      expect((await t.customer.as.get(`/trips/${t.id}`).expect(200)).body.status).toBe('delivered');
      await t.customer.as.post(`/trips/${t.id}/cash-paid`).expect(200);

      // The customer pays later: closed as paid, the fee now goes on the driver's week.
      await finance
        .post(`/admin/bookings/${t.id}/close`)
        .send({ outcome: 'paid', reason: 'Paid at the office' })
        .expect(200);
      expect((await row(t.id)).status).toBe('completed');
      await ctx.app.get(FeesLedger).sync(t.d.userId);
      expect((await row(t.id)).feeStatementId).not.toBeNull();
      const records = await audits(b.id, 'booking.closed');
      expect(records.map((r) => (r.changes as { after: string }[])[0].after).sort()).toEqual([
        'Completed',
        'Not paid',
      ]);
    });

    it('closing and the driver confirming the cash at once: one wins', async () => {
      const t = await delivered('Driver Close Race');
      const [staff, drv] = await Promise.all([
        finance
          .post(`/admin/bookings/${t.id}/close`)
          .send({ outcome: 'unpaid', reason: 'Race check' }),
        t.d.as.post('/drivers/me/trip/cash').send(meta()),
      ]);
      const b = await row(t.id);
      if (b.status === 'completed') {
        expect(drv.status).toBe(200);
        expect(staff.status).toBe(409);
      } else {
        expect(b.status).toBe('disputed');
        expect(staff.status).toBe(200);
        expect(drv.status).toBe(409);
      }
    });
  });

  // ——— Staff cancel ———

  describe('staff cancel', () => {
    it('needs "Give trips to drivers" and a reason', async () => {
      const t = await offered('Driver Cancel Rules');
      await viewer
        .post(`/admin/bookings/${t.id}/cancel`)
        .send({ by: 'customer', reason: 'Asked by phone' })
        .expect(403);
      await finance
        .post(`/admin/bookings/${t.id}/cancel`)
        .send({ by: 'customer', reason: 'Asked by phone' })
        .expect(403);
      await dispatcher
        .post(`/admin/bookings/${t.id}/cancel`)
        .send({ by: 'customer', reason: 'no' })
        .expect(400);
      await dispatcher
        .post(`/admin/bookings/${t.id}/cancel`)
        .send({ by: 'someone', reason: 'Asked by phone' })
        .expect(400);
    });

    it('while searching: gives back the staff discounts; the customer is told', async () => {
      const type = await truckType();
      const customer = await phoneSignIn(ctx, nextIp(), 'customer');
      const disc = await ctx.prisma.customerDiscount.create({
        data: {
          customerId: customer.userId,
          amountP: 500,
          label: 'Sorry for the wait',
          givenById: dispatcherId,
        },
      });
      // A truck of this type exists (the journey check), but its driver is offline: the
      // booking keeps searching.
      await driver(type, 'Driver Offline Searching');
      const id = await book(customer, type, { off: 5 });
      expect(
        (await ctx.prisma.customerDiscount.findUniqueOrThrow({ where: { id: disc.id } })).usedOnId,
      ).not.toBeNull();
      const page = await dispatcher.get(`/admin/bookings/${id}`).expect(200);
      expect(page.body).toMatchObject({ status: 'no_driver', cancellable: true });

      await dispatcher
        .post(`/admin/bookings/${id}/cancel`)
        .send({ by: 'driver', reason: 'No driver yet' })
        .expect(409, { code: 'NO_DRIVER' });
      const done = await dispatcher
        .post(`/admin/bookings/${id}/cancel`)
        .send({ by: 'customer', reason: 'Customer called: booked twice' })
        .expect(200);
      expect(done.body).toMatchObject({ status: 'cancelled' });
      expect(done.body.cancellable).toBeUndefined();
      expect(texts(done.body)).toContain(
        'Cancelled by Kojo Dispatch for the customer: Customer called: booked twice',
      );
      const b = await row(id);
      expect(b).toMatchObject({
        status: 'cancelled_by_customer',
        cancelReason: 'by_staff',
        cancelText: 'Customer called: booked twice',
      });
      expect(
        (await ctx.prisma.customerDiscount.findUniqueOrThrow({ where: { id: disc.id } })).usedOnId,
      ).toBeNull();
      const [told] = await notes(customer.userId, 'trip_cancelled');
      expect(told).toMatchObject({
        title: `Trip ${id} is cancelled`,
        body: 'Our team cancelled this trip. You have not been charged.',
        tripRef: id,
      });
      // The customer's receipt.
      const past = (await customer.as.get('/trips?scope=past').expect(200)).body;
      expect(past).toEqual([expect.objectContaining({ id, listStatus: 'cancelled', total: 0 })]);

      // Again: nothing more happens.
      await dispatcher
        .post(`/admin/bookings/${id}/cancel`)
        .send({ by: 'customer', reason: 'Customer called: booked twice' })
        .expect(200);
      const [record, ...more] = await audits(b.id, 'booking.cancelled_by_staff');
      expect(more).toHaveLength(0);
      expect(record).toMatchObject({
        category: 'booking',
        reason: 'Customer called: booked twice',
      });
      expect(record.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: 'Cancelled for', after: 'The customer' }),
          expect.objectContaining({ label: 'Staff discounts', after: 'Given back' }),
        ]),
      );
    });

    it('while offered: withdraws the offer, gives back the promo code', async () => {
      const type = await truckType();
      const customer = await phoneSignIn(ctx, nextIp(), 'customer');
      const code = `ST${randomBytes(3).toString('hex').toUpperCase()}`;
      await ctx.prisma.promo.create({
        data: {
          code,
          kind: 'cedis',
          amount: 10,
          worksOn: 'all',
          maxUses: 5,
          lastDay: new Date(Date.now() + 86_400_000),
          createdById: dispatcherId,
        },
      });
      const d = await driver(type, 'Driver Cancel Offered');
      await d.as
        .post('/drivers/me/online')
        .send({ position: point(north(0.5), 5) })
        .expect(200);
      const id = await book(customer, type, { promoCode: code, off: 10 });
      const offer = (await d.as.get('/drivers/me/offer').expect(200)).body as { id: string };
      const b = await row(id);
      expect(b.status).toBe('offered');
      expect(await ctx.prisma.promoRedemption.count({ where: { bookingId: b.id } })).toBe(1);

      await dispatcher
        .post(`/admin/bookings/${id}/cancel`)
        .send({ by: 'customer', reason: 'Customer found another truck' })
        .expect(200);
      expect(
        await ctx.prisma.bookingOffer.findUniqueOrThrow({ where: { id: offer.id } }),
      ).toMatchObject({
        status: 'withdrawn',
      });
      expect(
        (await ctx.prisma.driverPresence.findUniqueOrThrow({ where: { driverId: d.userId } }))
          .offerId,
      ).toBeNull();
      const push = await ctx.prisma.notification.findFirstOrThrow({
        where: { dedupeKey: `offer:${offer.id}` },
      });
      expect(push.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
      expect(await ctx.prisma.promoRedemption.count({ where: { bookingId: b.id } })).toBe(0);
      await d.as.post(`/offers/${offer.id}/accept`).expect(409, { code: 'OFFER_ENDED' });
      // A driver who only had an offer is not told about a cancel.
      expect(await notes(d.userId, 'customer_cancelled')).toHaveLength(0);
      const [record] = await audits(b.id, 'booking.cancelled_by_staff');
      expect(record.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: 'Promo code', after: 'Given back' }),
        ]),
      );
    });

    it('with a driver on the way, for the customer: the driver hears "customer cancelled"', async () => {
      const t = await accepted('Driver Cancel Accepted');
      await dispatcher
        .post(`/admin/bookings/${t.id}/cancel`)
        .send({ by: 'customer', reason: 'Customer called to cancel' })
        .expect(200);
      expect((await row(t.id)).status).toBe('cancelled_by_customer');
      const [driverNote] = await notes(t.d.userId, 'customer_cancelled');
      expect(driverNote).toMatchObject({
        title: 'Ama cancelled the trip',
        body: `Trip ${t.id} is off. You can take new loads.`,
      });
      expect(await notes(t.customer.userId, 'trip_cancelled')).toHaveLength(1);
      // The driver is free.
      expect((await t.d.as.get('/drivers/me/trip').expect(200)).text).toBe('');
      expect((await t.customer.as.get(`/trips/${t.id}`).expect(200)).body).toMatchObject({
        status: 'cancelled',
        cancelled: { fee: 0 },
      });
    });

    it('at the pickup, for the driver: cancelled by the driver, no fee, both told', async () => {
      const t = await accepted('Driver Cancel Pickup');
      await atPickup(t.d);
      const page = await dispatcher.get(`/admin/bookings/${t.id}`).expect(200);
      expect(page.body).toMatchObject({ status: 'at_pickup', cancellable: true });
      const done = await dispatcher
        .post(`/admin/bookings/${t.id}/cancel`)
        .send({ by: 'driver', reason: 'Truck too small for the load; customer will rebook' })
        .expect(200);
      expect(texts(done.body)).toContain(
        'Cancelled by Kojo Dispatch for the driver or truck: Truck too small for the load; customer will rebook',
      );
      expect((await row(t.id)).status).toBe('cancelled_by_driver');
      const [driverNote] = await notes(t.d.userId, 'trip_cancelled');
      expect(driverNote).toMatchObject({
        title: `Trip ${t.id} is cancelled`,
        body: 'Our team cancelled this trip. You can take new loads.',
      });
      expect(await notes(t.d.userId, 'customer_cancelled')).toHaveLength(0);
      expect(await notes(t.customer.userId, 'trip_cancelled')).toHaveLength(1);
      const trip = await t.customer.as.get(`/trips/${t.id}`).expect(200);
      expect(trip.body).toMatchObject({ status: 'cancelled', cancelled: { fee: 0 } });
      // Not on the driver's score (only the driver's own cancels count).
      expect(
        await ctx.prisma.bookingEvent.count({
          where: { kind: 'driver_cancelled', actorId: t.d.userId },
        }),
      ).toBe(0);
    });

    it('refuses once the goods are loaded or delivered', async () => {
      const t = await accepted('Driver Cancel Loaded');
      await loaded(t.d, t.customer, t.id);
      const page = await dispatcher.get(`/admin/bookings/${t.id}`).expect(200);
      expect(page.body.cancellable).toBeUndefined();
      await dispatcher
        .post(`/admin/bookings/${t.id}/cancel`)
        .send({ by: 'customer', reason: 'Customer called' })
        .expect(409, { code: 'LOADED' });
      const d = await delivered('Driver Cancel Delivered');
      await dispatcher
        .post(`/admin/bookings/${d.id}/cancel`)
        .send({ by: 'customer', reason: 'Customer called' })
        .expect(409, { code: 'DELIVERED' });
      expect((await row(t.id)).status).toBe('in_transit');
    });
  });

  // ——— The receiver's tracking link ———

  describe('tracking link', () => {
    const track = (token: string, ip = nextIp()) =>
      request(ctx.http).get(`/api/v1/track/${token}`).set('X-Forwarded-For', ip);

    it('shows the progress and never phone numbers, the PIN, prices or the customer', async () => {
      const t = await accepted('Kwame Tracker Mensah');
      const made = await t.customer.as.post(`/trips/${t.id}/tracking-link`).expect(200);
      expect(made.body).toMatchObject({
        token: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
        url: `http://localhost:5173/track/${made.body.token}`,
        expiresAt: expect.any(String),
      });
      // The same link again; nobody else's trip.
      const again = await t.customer.as.post(`/trips/${t.id}/tracking-link`).expect(200);
      expect(again.body.token).toBe(made.body.token);
      const stranger = await phoneSignIn(ctx, nextIp(), 'customer');
      await stranger.as.post(`/trips/${t.id}/tracking-link`).expect(404);
      const b = await row(t.id);
      expect(await audits(b.id, 'booking.tracking_link_made')).toHaveLength(1);
      const token = made.body.token as string;

      // On the way to the pickup: the driver's first name and plate, no truck position yet.
      const toPickup = await track(token).expect(200);
      expect(toPickup.headers['cache-control']).toBe('no-store');
      expect(toPickup.body).toMatchObject({
        trip: t.id,
        stage: 'to_pickup',
        from: 'Abossey Okai',
        to: { name: 'Community 1', area: 'Community 1' },
        driver: { firstName: 'Kwame', plate: t.d.plate },
      });
      expect(toPickup.body.truck).toBeUndefined();

      // Loaded: the truck's rough position and the minutes to the drop-off.
      await loaded(t.d, t.customer, t.id);
      const moving = await track(token).expect(200);
      expect(moving.body).toMatchObject({
        stage: 'on_the_way',
        truck: { at: { lat: 5.557, lng: -0.225 }, heading: 90, signalLost: false },
        etaMin: expect.any(Number),
      });
      expect((moving.body as { steps: { stage: string }[] }).steps.map((s) => s.stage)).toEqual([
        'booked',
        'to_pickup',
        'at_pickup',
        'on_the_way',
      ]);

      // Never shown.
      const text = JSON.stringify(moving.body);
      const pin = (await t.customer.as.get(`/trips/${t.id}`).expect(200)).body.pin as string;
      for (const secret of [
        t.customer.phone,
        t.customer.phone.slice(4),
        t.d.phone,
        t.d.phone.slice(4),
        'Ama',
        'Owusu',
        'Mensah',
        'Abossey Okai Road',
        String(b.totalP / 100),
      ])
        expect(text).not.toContain(secret);
      expect(Object.keys(moving.body)).not.toEqual(
        expect.arrayContaining(['pin', 'price', 'total', 'phone', 'customer']),
      );
      expect(text).not.toContain(`"${pin}"`);
    });

    it('goes in the receiver’s text, and can be stopped and made again', async () => {
      const t = await accepted('Driver Tracker Share');
      const receiver = `+2332${String(Date.now()).slice(-8)}`;
      await t.customer.as
        .post(`/trips/${t.id}/share`)
        .send({ name: 'Yaw Owusu', phone: receiver })
        .expect(200);
      const sms = ctx.sms.lastMessageTo(receiver) ?? '';
      const url = /Follow the truck: (\S+)$/.exec(sms)?.[1] ?? '';
      expect(url).toMatch(/^http:\/\/localhost:5173\/track\/[A-Za-z0-9_-]{32}$/);
      const token = url.split('/').pop()!;
      // The customer copies the same link.
      expect(
        (await t.customer.as.post(`/trips/${t.id}/tracking-link`).expect(200)).body.token,
      ).toBe(token);
      await track(token).expect(200);

      await t.customer.as.delete(`/trips/${t.id}/tracking-link`).expect(200, { ok: true });
      await t.customer.as.delete(`/trips/${t.id}/tracking-link`).expect(200, { ok: true });
      await track(token).expect(410, { code: 'LINK_ENDED' });
      const b = await row(t.id);
      expect(await audits(b.id, 'booking.tracking_link_stopped')).toHaveLength(1);
      const fresh = (await t.customer.as.post(`/trips/${t.id}/tracking-link`).expect(200)).body;
      expect(fresh.token).not.toBe(token);
      await track(fresh.token).expect(200);
    });

    it('ends an hour after delivery or a cancel; ended trips get no new link', async () => {
      const t = await delivered('Driver Tracker Ends');
      await t.customer.as.post(`/trips/${t.id}/tracking-link`).expect(409, { code: 'TRIP_ENDED' });
      // A link made while the trip was on still works for the grace hour, without the driver.
      const t2 = await accepted('Driver Tracker Grace');
      const token = (await t2.customer.as.post(`/trips/${t2.id}/tracking-link`).expect(200)).body
        .token as string;
      await dispatcher
        .post(`/admin/bookings/${t2.id}/cancel`)
        .send({ by: 'customer', reason: 'Customer called' })
        .expect(200);
      const ended = await track(token).expect(200);
      expect(ended.body).toMatchObject({ stage: 'cancelled' });
      expect(ended.body.driver).toBeUndefined();
      await ctx.prisma.booking.update({
        where: { number: numberOf(t2.id) },
        data: { cancelledAt: new Date(Date.now() - 61 * 60_000) },
      });
      await track(token).expect(410, { code: 'LINK_ENDED' });
    });

    it('answers 404 for unknown tokens and limits views per address', async () => {
      await track('A'.repeat(32)).expect(404, { code: 'NOT_FOUND' });
      await track('not-a-token').expect(404, { code: 'NOT_FOUND' });
      const ip = nextIp();
      for (let i = 0; i < 60; i++) await track('B'.repeat(32), ip).expect(404);
      const limited = await track('B'.repeat(32), ip).expect(429);
      expect(limited.body).toMatchObject({
        code: 'TOO_MANY_REQUESTS',
        retryAfter: expect.any(Number),
      });
      // Another address is not affected.
      await track('B'.repeat(32)).expect(404);
    });
  });
});
