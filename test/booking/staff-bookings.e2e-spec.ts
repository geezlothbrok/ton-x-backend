import { randomBytes } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { eventually } from '../setup/wait.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';
import { uniquePhone } from '../setup/prisma.js';

const ABOSSEY = { lat: 5.5568, lng: -0.2253 };
const COMMUNITY_1 = { lat: 5.6698, lng: -0.0166 };

const picked = (title: string, at: { lat: number; lng: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  address: `${title}, ${title} Road, Accra`,
  area: title,
  at,
});
const key = () => `k_${randomBytes(9).toString('base64url')}`;
/** Tomorrow at a time of day, Ghana time (UTC). */
const tomorrowAt = (hhmm: string) =>
  `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T${hhmm}:00.000Z`;

let ipCount = 0;
const nextIp = () => `10.7.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;

type Booking = {
  id: string;
  status: string;
  customer: { id: string; name: string; phone: string };
  bookedBy?: string;
  events: { text: string }[];
  pickupAt?: string;
  money: { cashToCollect: number };
};
type Quote = {
  km: number;
  total: number;
  baseFare: number;
  distanceFare: number;
  priceVersion: string;
  eligible: boolean;
  reason?: string;
};

/** New booking for a caller (D-040): staff book for someone on the phone. */
describe('staff bookings (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let staff: Awaited<ReturnType<typeof staffSignIn>>;

  beforeAll(async () => {
    ctx = await createTestApp();
    const desk = await createStaff(ctx, {
      permissions: ['bookings.create', 'bookings.view', 'bookings.assign'],
      name: 'Kofi Desk',
    });
    staff = await staffSignIn(ctx, nextIp(), desk);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /** A truck type only this test uses, shown and priced. */
  async function truckType(name: string, hidden = false) {
    const full = `${name} ${randomBytes(3).toString('hex')}`;
    const t = await ctx.prisma.truckType.create({
      data: {
        name: full,
        nameKey: full.toLowerCase(),
        category: 'light',
        canCarry: 'Up to 1.5 tonnes',
        goodFor: 'Tests',
        hidden,
        sortOrder: 0,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    return t.id;
  }

  /** An approved driver of this type, online at Abossey Okai. */
  async function onlineDriver(typeId: string, fullName: string) {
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
    await d.as
      .post('/drivers/me/online')
      .send({
        position: {
          latitude: ABOSSEY.lat + 0.009,
          longitude: ABOSSEY.lng,
          accuracy: 10,
          heading: 90,
          speed: 5,
          at: new Date(Date.now() - 5000).toISOString(),
        },
      })
      .expect(200);
    return d;
  }

  const offerOf = async (d: SignedInUser) => {
    const r = await d.as.get('/drivers/me/offer').expect(200);
    return r.text ? (r.body as { id: string }) : null;
  };

  const quote = async (typeId: string, extra: object = {}) =>
    (
      await staff
        .post('/admin/bookings/quote')
        .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1, typeId, helpers: 0, ...extra })
        .expect(200)
    ).body as Quote;

  const body = (typeId: string, q: Quote, extra: object = {}) => ({
    customerPhone: uniquePhone(),
    customerName: 'Ama Caller',
    pickup: picked('Abossey Okai', ABOSSEY),
    dropoff: picked('Community 1', COMMUNITY_1),
    typeId,
    goods: 'spare-parts',
    weight: 'under-1t',
    helpers: 0,
    findDriver: 'auto',
    priceVersion: q.priceVersion,
    total: q.total,
    ...extra,
  });

  it('is only for staff who may make bookings', async () => {
    const viewer = await createStaff(ctx, { permissions: ['bookings.view', 'customers.view'] });
    const looker = await staffSignIn(ctx, nextIp(), viewer);
    await looker.get('/admin/places?q=abossey').expect(403);
    await looker.get('/admin/bookings/truck-types').expect(403);
    await looker
      .get(`/admin/customers/lookup?phone=${encodeURIComponent(uniquePhone())}`)
      .expect(403);
    await looker.post('/admin/bookings/quote').send({}).expect(403);
    await looker.post('/admin/bookings').set('Idempotency-Key', key()).send({}).expect(403);
  });

  it('finds places, bookable trucks and prices line by line', async () => {
    const found = (await staff.get('/admin/places?q=abossey').expect(200)).body as {
      id: string;
      address: string;
      area: string;
      at: { lat: number; lng: number };
    }[];
    expect(found[0]).toMatchObject({
      id: 'p-abossey',
      address: 'Abossey Okai, Ring Road West',
      area: 'Abossey Okai',
      at: { lat: 5.5568, lng: -0.2253 },
    });
    expect((await staff.get('/admin/places?q=a').expect(200)).body).toEqual([]);

    const shown = await truckType('Test staff shown');
    const hidden = await truckType('Test staff hidden', true);
    const trucks = (await staff.get('/admin/bookings/truck-types').expect(200)).body as {
      typeId: string;
    }[];
    expect(trucks.map((t) => t.typeId)).toContain(shown);
    expect(trucks.map((t) => t.typeId)).not.toContain(hidden);

    const q = await quote(shown, { helpers: 1 });
    expect(q).toMatchObject({ baseFare: 100, perKm: 10, helperEach: expect.any(Number) });
    expect(q.distanceFare).toBe(q.km * 10);
    expect(q.priceVersion).toMatch(/^[0-9a-f]{16}$/);
    await staff
      .post('/admin/bookings/quote')
      .send({ pickup: ABOSSEY, dropoff: ABOSSEY, typeId: shown, helpers: 0 })
      .expect(422, { code: 'SAME_PLACE' });
    await staff
      .post('/admin/bookings/quote')
      .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1, typeId: hidden, helpers: 0 })
      .expect(422, { code: 'NO_TRUCK' });
  });

  it('books for a new caller, makes their account, texts them and offers it to drivers', async () => {
    const type = await truckType('Test staff auto');
    const d = await onlineDriver(type, 'Yaw Staffbook');
    const q = await quote(type, { goods: { kind: 'spare-parts', weight: 'under-1t' } });
    expect(q.eligible).toBe(true);
    const b = body(type, q);
    const phone = b.customerPhone;
    expect(
      (await staff.get(`/admin/customers/lookup?phone=${encodeURIComponent(phone)}`).expect(200))
        .body,
    ).toEqual({ customer: null });

    // A new caller needs a name.
    const k = key();
    await staff
      .post('/admin/bookings')
      .set('Idempotency-Key', k)
      .send({ ...b, customerName: undefined })
      .expect(422, { code: 'INVALID', field: 'customerName' });
    await staff.post('/admin/bookings').send(b).expect(400, { code: 'IDEMPOTENCY_KEY_NEEDED' });

    const made = (await staff.post('/admin/bookings').set('Idempotency-Key', k).send(b).expect(201))
      .body as Booking;
    expect(made).toMatchObject({
      status: 'no_driver',
      customer: { name: 'Ama Caller', phone },
      bookedBy: 'Kofi Desk',
      money: { cashToCollect: q.total },
    });
    expect(made.events.map((e) => e.text)).toContain('Booked by Kofi Desk for a caller');
    expect(ctx.sms.lastMessageTo(phone)).toMatch(
      new RegExp(`^TON X: trip ${made.id} is booked, Abossey Okai to Community 1`),
    );
    // Plain SMS letters only (GHS, not GH₵), so each part holds 160 characters (D-059).
    expect(ctx.sms.lastMessageTo(phone)).toMatch(/GHS \d/);
    expect(ctx.sms.lastMessageTo(phone)).not.toMatch(/₵/);
    // Dispatch may retry its first step a few seconds later on a busy database.
    expect(await eventually(() => offerOf(d))).not.toBeNull();

    // Pressing Book again gives the same trip; the key cannot be used for another booking.
    const again = (
      await staff.post('/admin/bookings').set('Idempotency-Key', k).send(b).expect(201)
    ).body as Booking;
    expect(again.id).toBe(made.id);
    await staff
      .post('/admin/bookings')
      .set('Idempotency-Key', k)
      .send({ ...b, helpers: 1 })
      .expect(422, { code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await ctx.prisma.booking.count({ where: { customerId: made.customer.id } })).toBe(1);

    // The caller is a customer now, and sees the trip once they sign in.
    expect(
      (await staff.get(`/admin/customers/lookup?phone=${encodeURIComponent(phone)}`).expect(200))
        .body,
    ).toEqual({ customer: { id: made.customer.id, name: 'Ama Caller', trips: 0 } });
    const caller = await phoneSignIn(ctx, nextIp(), 'customer', phone);
    expect(caller.userId).toBe(made.customer.id);
    await caller.as.get(`/bookings/${made.id}`).expect(200);

    await caller.as.post(`/bookings/${made.id}/cancel`).send({}).expect(200);
    await d.as.post('/drivers/me/offline').expect(200);
  });

  it('refuses an old price, a blocked caller and a truck that cannot go', async () => {
    const type = await truckType('Test staff refuse');
    const d = await onlineDriver(type, 'Kwesi Refuse');
    const q = await quote(type);
    await staff
      .post('/admin/bookings')
      .set('Idempotency-Key', key())
      .send(body(type, q, { total: q.total + 5 }))
      .expect(409, { code: 'PRICE_CHANGED', total: q.total });
    await staff
      .post('/admin/bookings')
      .set('Idempotency-Key', key())
      .send(body(type, q, { priceVersion: '0000000000000000' }))
      .expect(409, { code: 'PRICE_CHANGED', total: q.total });

    const known = await phoneSignIn(ctx, nextIp(), 'customer');
    const blocker = await createStaff(ctx, { permissions: ['customers.change'] });
    await ctx.prisma.accountBlock.create({
      data: {
        userId: known.userId,
        scope: 'customer',
        length: 'review',
        reason: 'Did not pay a driver',
        createdById: blocker.id,
      },
    });
    const look = (
      await staff
        .get(`/admin/customers/lookup?phone=${encodeURIComponent(known.phone)}`)
        .expect(200)
    ).body as { customer: { blocked?: { reason: string } } };
    expect(look.customer.blocked).toEqual({ reason: 'Did not pay a driver' });
    await staff
      .post('/admin/bookings')
      .set('Idempotency-Key', key())
      .send(body(type, q, { customerPhone: known.phone }))
      .expect(409, { code: 'CUSTOMER_BLOCKED' });

    // No driver of this type exists: the journey check says no.
    const lonely = await truckType('Test staff lonely');
    const lq = await quote(lonely);
    expect(lq.eligible).toBe(false);
    await staff
      .post('/admin/bookings')
      .set('Idempotency-Key', key())
      .send(body(lonely, lq))
      .expect(409)
      .expect((r) => expect(r.body.code).toBe('NOT_ELIGIBLE'));
    await d.as.post('/drivers/me/offline').expect(200);
  });

  it('keeps a load for staff to give out, and books later pickups in the allowed hours', async () => {
    const type = await truckType('Test staff manual');
    const d = await onlineDriver(type, 'Efua Manual');
    const q = await quote(type);
    // Only this file keeps loads for staff, so the count moves by exactly this load.
    const kept = async () =>
      ((await staff.get('/admin/overview/desk').expect(200)).body as { bookings: number }).bookings;
    const keptBefore = await kept();

    const manual = (
      await staff
        .post('/admin/bookings')
        .set('Idempotency-Key', key())
        .send(body(type, q, { findDriver: 'manual' }))
        .expect(201)
    ).body as Booking;
    expect(manual.status).toBe('no_driver');
    expect(await offerOf(d)).toBeNull();
    // Staff are reminded of it: the Bookings badge and its own overview line (D-099).
    expect(await kept()).toBe(keptBefore + 1);
    const needs = (
      (await staff.get('/admin/overview/today').expect(200)).body as {
        needs: { keptForStaff: number; keptWaitMin: number; keptOldest: string | null };
      }
    ).needs;
    expect(needs.keptForStaff).toBe(keptBefore + 1);
    expect(needs.keptOldest).toMatch(/^TX-\d+$/);
    const given = (
      await staff
        .post(`/admin/bookings/${manual.id}/assign`)
        .send({ driverId: d.userId })
        .expect(200)
    ).body as Booking;
    expect(given.status).toBe('to_pickup');
    expect(await kept()).toBe(keptBefore);

    for (const pickupAt of [
      tomorrowAt('10:15'), // not on the half hour
      tomorrowAt('21:00'), // after 20:00
      tomorrowAt('05:30'), // before 6:00
      new Date(Date.now() + 8 * 86_400_000).toISOString().slice(0, 10) + 'T10:00:00.000Z',
    ]) {
      await staff
        .post('/admin/bookings')
        .set('Idempotency-Key', key())
        .send(body(type, q, { pickupAt }))
        .expect(422, { code: 'INVALID', field: 'pickupAt' });
    }
    const later = (
      await staff
        .post('/admin/bookings')
        .set('Idempotency-Key', key())
        .send(body(type, q, { pickupAt: tomorrowAt('10:00') }))
        .expect(201)
    ).body as Booking;
    expect(later).toMatchObject({ status: 'scheduled', pickupAt: tomorrowAt('10:00') });
    expect(later.events.map((e) => e.text)).toContain('Booked for later by Kofi Desk for a caller');
    expect(ctx.sms.lastMessageTo(later.customer.phone)).toMatch(/Pickup \w{3} \d+ \w{3}, 10:00/);

    await d.as
      .post('/drivers/me/trip/cancel')
      .send({ reason: { code: 'other' } })
      .expect(200);
    await d.as.post('/drivers/me/offline').expect(200);
  });
});
