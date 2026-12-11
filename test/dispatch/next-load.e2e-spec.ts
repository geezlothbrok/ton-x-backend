import { randomBytes } from 'node:crypto';
import { DispatchService } from '../../src/dispatch/dispatch.service.js';
import { createTestApp } from '../setup/app.js';
import { phoneSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';

type LatLng = { latitude: number; longitude: number };
const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const KM = 0.009;
const near = (c: LatLng, kmNorth: number) => ({
  latitude: c.latitude + kmNorth * KM,
  longitude: c.longitude,
});
const place = (title: string, coord: LatLng) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});
const key = () => `k_${randomBytes(9).toString('base64url')}`;
const point = (c: LatLng) => ({
  latitude: c.latitude,
  longitude: c.longitude,
  accuracy: 10,
  heading: 90,
  speed: 5,
  at: new Date(Date.now() - 5_000).toISOString(),
});

let ipCount = 0;
const nextIp = () => `10.7.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;

/**
 * D-092 next load: a driver finishing a trip (near the drop-off, offloading, waiting to be
 * paid) is offered one load around where they are; its customer is told why the driver
 * comes a little later.
 */
describe('next load (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const full = `Test next ${randomBytes(3).toString('hex')}`;
    const t = await ctx.prisma.truckType.create({
      data: {
        name: full,
        nameKey: full.toLowerCase(),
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
    return d;
  }

  async function book(who: SignedInUser, typeId: string, from: LatLng, to: LatLng) {
    const q = (await who.as.post('/quotes').send({ pickup: from, dropoff: to }).expect(200))
      .body as { quoteId: string; prices: Record<string, { total: number }> };
    const res = await who.as
      .post('/bookings')
      .set('Idempotency-Key', key())
      .send({
        quoteId: q.quoteId,
        truckTypeId: typeId,
        pickup: place('Pickup', from),
        dropoff: place('Dropoff', to),
        stops: [],
        goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
        when: { mode: 'now' },
        quotedTotal: q.prices[typeId].total,
      })
      .expect(201);
    return res.body.bookingId as string;
  }

  const row = (trip: string) =>
    ctx.prisma.booking.findUniqueOrThrow({ where: { number: Number(trip.slice(3)) } });
  /** Look for a driver again now (the search would, within RETRY_SECONDS). */
  const kick = async (trip: string) => ctx.app.get(DispatchService).kick((await row(trip)).id);
  /** The driver's phone is here (as if its positions had been accepted). */
  const at = (driverId: string, c: LatLng) =>
    ctx.prisma.$executeRaw`UPDATE driver_presence SET lat = ${c.latitude}, lng = ${c.longitude},
      location = ST_SetSRID(ST_MakePoint(${c.longitude}, ${c.latitude}), 4326)::geography,
      received_at = now() WHERE driver_id = ${driverId}::uuid`;
  const setStatus = async (trip: string, data: object) =>
    ctx.prisma.booking.update({ where: { id: (await row(trip)).id }, data });
  const offerOf = async (d: SignedInUser) => {
    const r = await d.as.get('/drivers/me/offer').expect(200);
    return r.text ? (r.body as { id: string; afterTrip?: boolean }) : null;
  };

  it('offers one load near the drop-off, tells its customer, and runs it after the trip', async () => {
    const type = await truckType();
    const d = await driver(type, 'Kwame Next');
    await d.as
      .post('/drivers/me/online')
      .send({ position: point(near(ABOSSEY, 0.5)) })
      .expect(200);
    const first = await phoneSignIn(ctx, nextIp(), 'customer');
    const x = await book(first, type, ABOSSEY, COMMUNITY_1);
    const offer = await offerOf(d);
    expect(offer?.afterTrip).toBeUndefined();
    await d.as.post(`/offers/${offer?.id}/accept`).expect(200);

    // Still going to the pickup (here, 3 km from the drop-off): no other loads.
    await at(d.userId, near(COMMUNITY_1, 3));
    const second = await phoneSignIn(ctx, nextIp(), 'customer');
    const y = await book(second, type, near(COMMUNITY_1, 4), ABOSSEY);
    expect(await offerOf(d)).toBeNull();

    // On the way and 3 km from the drop-off: the load near where the driver is now.
    await setStatus(x, { status: 'in_transit', arrivedPickupAt: new Date(), loadedAt: new Date() });
    await kick(y);
    const next = await offerOf(d);
    expect(next).toMatchObject({ afterTrip: true });
    const taken = await d.as.post(`/offers/${next?.id}/accept`).expect(200);
    // The phone stays on the trip being finished, with the next load below it.
    expect(taken.body).toMatchObject({
      id: x,
      status: 'in_transit',
      next: { id: y, customer: { firstName: expect.any(String) }, toPickupKm: expect.any(Number) },
    });
    const told = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: second.userId, kind: 'trip_accepted' },
    });
    expect(told).toMatchObject({
      title: 'Kwame Next is coming next',
      body: `Finishing a trip nearby first. Trip ${y}`,
    });

    // The customer sees that the driver is finishing a trip, with time for it; no road line.
    const waiting = (await second.as.get(`/trips/${y}`).expect(200)).body;
    expect(waiting).toMatchObject({ status: 'to_pickup', finishing: 'trip' });
    expect(waiting.etaMin).toBeGreaterThanOrEqual(20);
    expect(waiting.routePolyline).toBeUndefined();
    expect(waiting.route).toHaveLength(1);
    // The first customer sees nothing of it.
    expect((await first.as.get(`/trips/${x}`).expect(200)).body.finishing).toBeUndefined();

    // One at a time: nothing more until the next load starts.
    const third = await phoneSignIn(ctx, nextIp(), 'customer');
    const z = await book(third, type, near(COMMUNITY_1, 2), ABOSSEY);
    expect(await offerOf(d)).toBeNull();

    // Offloading: the customer is told so.
    await setStatus(x, { status: 'arrived_dropoff', arrivedDropoffAt: new Date() });
    expect((await second.as.get(`/trips/${y}`).expect(200)).body.finishing).toBe('offloading');

    // Giving the next load back: it goes to the search again, and the driver can be offered
    // another (not that one again).
    await d.as
      .post('/drivers/me/trip/next/cancel')
      .send({ reason: { code: 'truck_problem' } })
      .expect(200, { ok: true });
    expect((await row(y)).driverId).toBeNull();
    expect((await d.as.get('/drivers/me/trip').expect(200)).body.next).toBeUndefined();
    await kick(z);
    const again = await offerOf(d);
    expect(again).toMatchObject({ afterTrip: true });
    await d.as.post(`/offers/${again?.id}/accept`).expect(200);

    // Paid: the finished trip shows first (to rate it), then the next load is the trip.
    await setStatus(x, {
      status: 'completed',
      deliveredAt: new Date(),
      receivedBy: 'Ama',
      signature: 'M10 20 L30 40',
      completedAt: new Date(),
    });
    const done = (await d.as.get('/drivers/me/trip').expect(200)).body;
    expect(done).toMatchObject({ id: x, status: 'done', next: { id: z } });
    expect((await third.as.get(`/trips/${z}`).expect(200)).body.finishing).toBeUndefined();
    await d.as
      .post('/drivers/me/trip/finish')
      .send({ opId: `st-next-${Date.now().toString(36)}`, at: new Date().toISOString() })
      .expect(200);
    const now = (await d.as.get('/drivers/me/trip').expect(200)).body;
    expect(now).toMatchObject({ id: z, status: 'to_pickup' });
    expect(now.next).toBeUndefined();
  });

  it('offers nothing to a driver finishing a trip who is late with a fee not found', async () => {
    const type = await truckType();
    const d = await driver(type, 'Yaw Stopped');
    await d.as
      .post('/drivers/me/online')
      .send({ position: point(near(ABOSSEY, 0.5)) })
      .expect(200);
    const first = await phoneSignIn(ctx, nextIp(), 'customer');
    const x = await book(first, type, ABOSSEY, COMMUNITY_1);
    const offer = await offerOf(d);
    await d.as.post(`/offers/${offer?.id}/accept`).expect(200);
    await setStatus(x, {
      status: 'arrived_dropoff',
      arrivedPickupAt: new Date(),
      loadedAt: new Date(),
      arrivedDropoffAt: new Date(),
    });
    await at(d.userId, COMMUNITY_1);

    // Late again after staff did not find the fee payment (D-090): finishes the trip, but
    // gets no next load.
    const day = 86_400_000;
    const monday = new Date(Date.UTC(2026, 10, 30));
    await ctx.prisma.driverFeeStatement.create({
      data: {
        driverId: d.userId,
        periodStart: monday,
        dueOn: new Date(Date.now() - 2 * day),
        trips: 1,
        cashP: 50_000,
        amountP: 5_000,
        notFoundAt: new Date(),
        notFoundMomoId: '5519873',
        notFoundReason: 'Not in the TON X account.',
      },
    });
    const second = await phoneSignIn(ctx, nextIp(), 'customer');
    await book(second, type, near(COMMUNITY_1, 2), ABOSSEY);
    expect(await offerOf(d)).toBeNull();
  });
});
