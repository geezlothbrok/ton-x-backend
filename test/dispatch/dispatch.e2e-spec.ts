import { randomBytes } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';
import { eventually } from '../setup/wait.js';

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
/** About 1 km of latitude. */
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
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const point = (c: { latitude: number; longitude: number }, agoSec = 0, accuracy = 10) => ({
  latitude: c.latitude,
  longitude: c.longitude,
  accuracy,
  heading: 90,
  speed: 5,
  at: new Date(Date.now() - agoSec * 1000).toISOString(),
});

let ipCount = 0;
const nextIp = () => `10.5.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;

/** Dispatch (Phase 4 step 3, D-051): online drivers, offers, accepting, later loads, staff. */
describe('dispatch (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let customer: SignedInUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    customer = await phoneSignIn(ctx, nextIp(), 'customer');
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /** A truck type only this test uses, so parallel test files never see its drivers. */
  async function truckType(name: string) {
    const full = `${name} ${randomBytes(3).toString('hex')}`;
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

  /** An approved driver with a truck of this type, signed in to the driver app. */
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

  const online = (d: SignedInUser, at: { latitude: number; longitude: number }) =>
    d.as
      .post('/drivers/me/online')
      .send({ position: point(at, 5) })
      .expect(200);

  /** Books a truck of this type for now (or later), as the customer app does. */
  async function book(typeId: string, when: object = { mode: 'now' }, who = customer) {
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
        when,
        quotedTotal: q.prices[typeId].total,
      })
      .expect(201);
    return res.body.bookingId as string;
  }

  const offerOf = async (d: SignedInUser) => {
    const r = await d.as.get('/drivers/me/offer').expect(200);
    return r.text
      ? (r.body as { id: string; expiresAt: string; keep: number; cash: number })
      : null;
  };
  /**
   * The offer a driver should get. Dispatch normally makes it before the request answers,
   * but when the database is busy the step is retried a few seconds later (the sweep's
   * safety net), so wait for it with a ceiling. "No offer" checks stay immediate.
   */
  const offerSoon = (d: SignedInUser) => eventually(() => offerOf(d));
  const numberOf = (id: string) => Number(id.slice(3));
  const eventsOf = async (id: string) =>
    (
      await ctx.prisma.bookingEvent.findMany({
        where: { booking: { number: numberOf(id) } },
        orderBy: [{ at: 'asc' }, { id: 'asc' }],
      })
    ).map((e) => e.kind);

  it('goes online only when approved, and checks every position', async () => {
    const type = await truckType('Test dispatch presence');
    const pending = await phoneSignIn(ctx, nextIp(), 'driver');
    await pending.as
      .post('/drivers/me/online')
      .send({ position: point(ABOSSEY) })
      .expect(403, { code: 'NOT_APPROVED' });

    const d = await driver(type, 'Driver Presence');
    await d.as
      .post('/drivers/me/online')
      .send({ position: point(ABOSSEY, 0, 500) })
      .expect(422, { code: 'POSITION_NEEDED', why: 'imprecise' });
    await d.as
      .post('/drivers/me/online')
      .send({ position: point({ latitude: 51.5, longitude: -0.12 }) })
      .expect(422, { code: 'POSITION_NEEDED', why: 'outside' });
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(ABOSSEY)] })
      .expect(409, { code: 'NOT_ONLINE' });

    const on = await d.as
      .post('/drivers/me/online')
      .send({ position: point(ABOSSEY, 90) })
      .expect(200);
    expect(on.body).toMatchObject({ online: true, position: { coord: ABOSSEY } });

    // 50 km in a minute is no truck; a point from the future is refused; a short move is fine.
    const r = await d.as
      .post('/drivers/me/location')
      .send({
        points: [point(north(50), 30), point(north(0.2), -300), point(north(0.2), 0)],
      })
      .expect(200);
    expect(r.body).toEqual({ accepted: 1, refused: 2, onTrip: false });
    const p = await ctx.prisma.driverPresence.findUniqueOrThrow({ where: { driverId: d.userId } });
    expect(p.lat).toBeCloseTo(north(0.2).latitude, 5);
    expect(p.refusedPoints).toBe(2);
    // Accepted in the same send as the future point: the clock is not the problem.
    expect((await d.as.get('/drivers/me/status').expect(200)).body).not.toHaveProperty(
      'clockAhead',
    );

    // A phone whose clock is 5 minutes ahead: everything it sends is refused, and the app
    // is told why (D-103) until a point is accepted again.
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(north(0.3), -300), point(north(0.3), -290)] })
      .expect(200, { accepted: 0, refused: 2, onTrip: false });
    expect((await d.as.get('/drivers/me/status').expect(200)).body).toMatchObject({
      clockAhead: true,
    });
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(north(0.3), 0)] })
      .expect(200, { accepted: 1, refused: 0, onTrip: false });
    expect((await d.as.get('/drivers/me/status').expect(200)).body).not.toHaveProperty(
      'clockAhead',
    );
    await d.as
      .post('/drivers/me/online')
      .send({ position: point(north(0.3), -300) })
      .expect(422, { code: 'POSITION_NEEDED', why: 'future' });

    const off = await d.as.post('/drivers/me/offline').expect(200);
    expect(off.body.online).toBe(false);
    expect(off.body.position).toBeUndefined();
    const after = await ctx.prisma.driverPresence.findUniqueOrThrow({
      where: { driverId: d.userId },
    });
    expect(after).toMatchObject({ online: false, lat: null, lng: null });
  });

  it('offers a load to the nearest driver, then the next, one at a time', async () => {
    const type = await truckType('Test dispatch offers');
    const a = await driver(type, 'Driver Near');
    const b = await driver(type, 'Driver Further');
    const far = await driver(type, 'Driver Far');
    await online(a, north(1));
    await online(b, north(3));
    await online(far, north(30)); // outside the 25 km search

    const id = await book(type);
    const offerA = await offerSoon(a);
    expect(offerA).toMatchObject({ cash: expect.any(Number), keep: expect.any(Number) });
    // D-079: with the estimate provider (tests), how far to the pickup is the estimate
    // (about 1 km straight × 1.18, at city speed) and there is no road line.
    const shown = (await a.as.get('/drivers/me/offer').expect(200)).body as Record<string, unknown>;
    const row = await ctx.prisma.bookingOffer.findUniqueOrThrow({ where: { id: offerA!.id } });
    expect(shown.toPickupKm).toBe(Math.round(row.distanceM / 100) / 10);
    expect(shown.toPickupKm).toBe(1.2);
    expect(shown.toPickupMin).toBe(3);
    expect(shown).not.toHaveProperty('toPickupPolyline');
    expect(await ctx.redis.keys(`offer-road:${offerA!.id}*`)).toEqual([]);
    expect(await offerOf(b)).toBeNull();

    // A driver cannot answer someone else's offer.
    await b.as.post(`/offers/${offerA!.id}/accept`).expect(404);

    await a.as.post(`/offers/${offerA!.id}/skip`).expect(200, { ok: true });
    await a.as.post(`/offers/${offerA!.id}/skip`).expect(200, { ok: true }); // safe twice
    expect(await offerOf(a)).toBeNull();
    const offerB = await offerSoon(b);
    expect(offerB).not.toBeNull();

    // B does not answer: after 20 seconds (and the grace) the offer ends. Nobody else is near.
    await ctx.prisma.bookingOffer.update({
      where: { id: offerB!.id },
      data: { sentAt: new Date(Date.now() - 40_000), expiresAt: new Date(Date.now() - 10_000) },
    });
    const s = await customer.as.get(`/bookings/${id}/status`).expect(200);
    expect(s.body.status).toBe('searching');
    expect(s.body.progress).toBeGreaterThanOrEqual(0.4); // 2 of 5 drivers asked
    expect(await offerOf(b)).toBeNull();
    expect(await offerOf(far)).toBeNull();
    // The read above ends the offer; a busy database can delay that step a few seconds.
    const events = await eventually(
      () => eventsOf(id),
      (e) => e.includes('offer_expired'),
    );
    expect(events).toEqual(['created', 'offered', 'offer_declined', 'offered', 'offer_expired']);

    await customer.as.post(`/bookings/${id}/cancel`).send({}).expect(200);
  });

  it('lets only one accept win, shows both sides the trip, and re-offers when the driver cancels', async () => {
    const type = await truckType('Test dispatch accept');
    const a = await driver(type, 'Kofi Mensah');
    const b = await driver(type, 'Yaw Asante');
    await online(a, north(1));
    await online(b, north(2));

    const id = await book(type);
    const offer = await offerSoon(a);
    // The offer also rings the phone by push, only until it runs out, never in the list (D-057).
    const ring = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: a.userId, kind: 'new_load', dedupeKey: `offer:${offer!.id}` },
    });
    expect(ring).toMatchObject({ title: 'New load near you', topic: 'essential' });
    expect(ring.expiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await a.as.get('/drivers/me/notifications').expect(200)).body).toEqual([]);
    const answers = await Promise.all([
      a.as.post(`/offers/${offer!.id}/accept`),
      a.as.post(`/offers/${offer!.id}/accept`),
    ]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const won = answers.find((r) => r.status === 200)!;
    expect(won.body).toMatchObject({ id, status: 'to_pickup', pickup: { title: 'Abossey Okai' } });
    expect(answers.find((r) => r.status === 409)!.body).toEqual({ code: 'OFFER_ENDED' });

    await customer.as
      .get(`/bookings/${id}/status`)
      .expect((r) => expect(r.body.status).toBe('driver_found'));
    const trip = await customer.as.get(`/trips/${id}`).expect(200);
    expect(trip.body).toMatchObject({
      id,
      status: 'to_pickup',
      driver: { name: 'Kofi Mensah', firstName: 'Kofi', initials: 'KM', tripCount: 0 },
      // The truck's description on the driver profile.
      vehicle: { plate: a.plate, colour: 'White', year: 2018, maxLoadKg: 1500 },
    });
    expect(trip.body.pin).toMatch(/^\d{4}$/);
    expect((await a.as.get('/drivers/me/trip').expect(200)).body.id).toBe(id);
    // The customer's list says who is coming (D-056).
    const news = (await customer.as.get('/customers/me/notifications').expect(200)).body;
    expect(news).toContainEqual(
      expect.objectContaining({
        title: 'Kofi Mensah is on the way',
        link: { pathname: '/trip/[id]', params: { id } },
      }),
    );
    // The driver's phone never gets the PIN.
    expect(JSON.stringify(won.body)).not.toContain(trip.body.pin as string);

    // On a trip: cannot go offline; positions are kept with the trip.
    await a.as.post('/drivers/me/offline').expect(409, { code: 'ON_TRIP' });
    const r = await a.as
      .post('/drivers/me/location')
      .send({ points: [point(north(0.9))] })
      .expect(200);
    expect(r.body).toMatchObject({ accepted: 1, onTrip: true });
    expect(
      await ctx.prisma.driverLocationPoint.count({ where: { booking: { number: numberOf(id) } } }),
    ).toBe(1);
    expect((await customer.as.get(`/trips/${id}`).expect(200)).body.truck.heading).toBe(90);

    // A phone that knows no heading (0 with no speed, as the Android emulator sends): the
    // server works it out from the move, about 110 m south (D-076).
    const unknown = (c: { latitude: number; longitude: number }) => ({
      ...point(c),
      heading: 0,
      speed: 0,
    });
    await a.as
      .post('/drivers/me/location')
      .send({ points: [unknown(north(0.8))] })
      .expect(200);
    let seen = (await customer.as.get(`/trips/${id}`).expect(200)).body;
    expect(seen.truck.heading).toBe(180);
    // With the estimate there is no road line: the app draws straight segments.
    expect(seen).not.toHaveProperty('routePolyline');
    expect(seen).not.toHaveProperty('remainingPolyline');
    // A few metres more: too little to say where it points, the last heading stays.
    await a.as
      .post('/drivers/me/location')
      .send({ points: [{ ...unknown(north(0.7995)), heading: null }] })
      .expect(200);
    seen = (await customer.as.get(`/trips/${id}`).expect(200)).body;
    expect(seen.truck.heading).toBe(180);
    // The trip keeps what the phone sent.
    const kept = await ctx.prisma.driverLocationPoint.findMany({
      where: { booking: { number: numberOf(id) } },
      orderBy: { recordedAt: 'asc' },
    });
    expect(kept.map((k) => k.heading)).toEqual([90, 0, null]);

    // The driver cancels: the load goes to the next driver at the same price, never back to them.
    await a.as
      .post('/drivers/me/trip/cancel')
      .send({ reason: { code: 'truck_problem' } })
      .expect(200, { ok: true });
    expect((await a.as.get('/drivers/me/trip').expect(200)).text).toBe('');
    expect(await offerOf(a)).toBeNull();
    expect(await offerSoon(b)).not.toBeNull();
    const gone = await customer.as.get(`/trips/${id}`).expect(200);
    expect(gone.body).toMatchObject({
      status: 'driver_cancelled',
      driverCancelReason: 'The truck has a problem',
    });
    // The audit record names the driver.
    const cancelled = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'booking.driver_cancelled', actorId: a.userId },
    });
    const aName = await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { userId: a.userId } });
    expect(cancelled.actorName).toBe(aName.fullName);
    // The customer is told, also with the app closed (D-058).
    expect((await customer.as.get('/customers/me/notifications').expect(200)).body).toContainEqual(
      expect.objectContaining({
        title: 'Kofi cancelled',
        subtitle: `We are finding you another driver for trip ${id}, at the same price.`,
        link: { pathname: '/trip/[id]', params: { id } },
      }),
    );

    // The customer cancels: the open offer is withdrawn.
    await customer.as.post(`/trips/${id}/cancel`).send({}).expect(200, { ok: true, fee: 0 });
    expect(await offerOf(b)).toBeNull();
    // It stays on the Trips tab as a receipt (step 4).
    const receipt = await customer.as.get(`/trips/${id}`).expect(200);
    expect(receipt.body).toMatchObject({ status: 'cancelled', cancelled: { fee: 0 } });
  });

  it('lets a driver take later loads three hours apart, and give them back', async () => {
    const type = await truckType('Test dispatch later');
    const e = await driver(type, 'Ama Owusu');
    const f = await driver(type, 'Kwesi Appiah');
    const first = await book(type, { mode: 'later', day: tomorrow(), time: '10:00' });
    const close = await book(type, { mode: 'later', day: tomorrow(), time: '11:30' });
    const apart = await book(type, { mode: 'later', day: tomorrow(), time: '14:00' });

    const list = (await e.as.get('/drivers/me/later-loads').expect(200)).body as {
      id: string;
      mine: boolean;
    }[];
    expect(list.map((l) => l.id)).toEqual([first, close, apart]);
    expect(list.every((l) => !l.mine)).toBe(true);

    const took = await e.as.post(`/drivers/me/later-loads/${first}/take`).expect(200);
    expect(took.body).toMatchObject({ id: first, mine: true });
    await e.as.post(`/drivers/me/later-loads/${first}/take`).expect(200); // safe twice
    await e.as.post(`/drivers/me/later-loads/${close}/take`).expect(409, { code: 'TIME_CLASH' });
    await e.as.post(`/drivers/me/later-loads/${apart}/take`).expect(200);
    await f.as.post(`/drivers/me/later-loads/${first}/take`).expect(409, { code: 'LOAD_TAKEN' });

    // The customer sees who took it, and it stays "booked for later".
    await customer.as
      .get(`/bookings/${first}`)
      .expect((r) => expect(r.body.driverName).toBe('Ama Owusu'));
    await customer.as
      .get(`/bookings/${first}/status`)
      .expect((r) => expect(r.body.status).toBe('scheduled'));
    const trips = (await customer.as.get('/trips?scope=active').expect(200)).body as {
      id: string;
      listStatus: string;
      driverFirstName?: string;
    }[];
    expect(trips.find((t) => t.id === first)).toMatchObject({
      listStatus: 'scheduled',
      driverFirstName: 'Ama',
    });

    await e.as.post(`/drivers/me/later-loads/${first}/drop`).expect(200, { ok: true });
    await f.as.post(`/drivers/me/later-loads/${first}/take`).expect(200);

    // A new pickup time releases the driver who agreed to the old one.
    await customer.as
      .patch(`/bookings/${apart}`)
      .send({ when: { day: tomorrow(), time: '16:00' } })
      .expect(200)
      .expect((r) => expect(r.body.driverName).toBeUndefined());
    const now = (await e.as.get('/drivers/me/later-loads').expect(200)).body as {
      id: string;
      mine: boolean;
    }[];
    expect(now.find((l) => l.id === apart)).toMatchObject({ mine: false });
    expect(await eventsOf(apart)).toEqual(['created', 'taken_ahead', 'rescheduled']);

    for (const id of [first, close, apart])
      await customer.as.post(`/bookings/${id}/cancel`).send({}).expect(200);
  });

  it('gives back every load when a driver deletes their account', async () => {
    const type = await truckType('Test dispatch leaving');
    const k = await driver(type, 'Leaving Driver');
    const other = await driver(type, 'Staying Driver');
    await online(k, north(1));
    const later = await book(type, { mode: 'later', day: tomorrow(), time: '09:00' });
    await k.as.post(`/drivers/me/later-loads/${later}/take`).expect(200);
    const now = await book(type);
    const offer = await offerSoon(k);
    await k.as.post(`/offers/${offer!.id}/accept`).expect(200);

    await k.as.delete('/drivers/me').expect(200, { ok: true });

    const list = (await other.as.get('/drivers/me/later-loads').expect(200)).body as {
      id: string;
      mine: boolean;
    }[];
    expect(list.find((l) => l.id === later)).toMatchObject({ mine: false });
    expect(await eventsOf(later)).toEqual(['created', 'taken_ahead', 'given_back']);
    await customer.as
      .get(`/bookings/${now}/status`)
      .expect((r) => expect(r.body.status).toBe('searching'));
    expect((await eventsOf(now)).slice(-1)).toEqual(['driver_cancelled']);

    for (const id of [later, now])
      await customer.as.post(`/bookings/${id}/cancel`).send({}).expect(200);
  });

  it('lets staff see the closest drivers, give a load to one, and watch the live map', async () => {
    const type = await truckType('Test dispatch staff');
    const other = await truckType('Test dispatch other');
    const g = await driver(type, 'Esi Darko');
    const h = await driver(other, 'Wrong Truck');
    const offlineDriver = await driver(type, 'Asleep Driver');
    await online(g, north(1));
    await online(h, north(1));
    const id = await book(type);
    expect(await offerSoon(g)).not.toBeNull();

    const viewer = await createStaff(ctx, { permissions: ['bookings.view'] });
    const looker = await staffSignIn(ctx, nextIp(), viewer);
    await looker.get(`/admin/bookings/${id}/candidates`).expect(403);

    const dispatcher = await createStaff(ctx, {
      permissions: ['bookings.assign', 'live.view'],
      name: 'Abena Dispatcher',
    });
    const staff = await staffSignIn(ctx, nextIp(), dispatcher);
    const candidates = (await staff.get(`/admin/bookings/${id}/candidates`).expect(200)).body as {
      driverId: string;
      score: number;
    }[];
    expect(candidates.map((c) => c.driverId)).toEqual([g.userId]);

    await staff
      .post(`/admin/bookings/${id}/assign`)
      .send({ driverId: h.userId })
      .expect(409, { code: 'WRONG_TRUCK' });
    await staff
      .post(`/admin/bookings/${id}/assign`)
      .send({ driverId: offlineDriver.userId })
      .expect(409, { code: 'DRIVER_OFFLINE' });
    const given = await staff
      .post(`/admin/bookings/${id}/assign`)
      .send({ driverId: g.userId })
      .expect(200);
    expect(given.body).toMatchObject({
      id,
      status: 'to_pickup',
      driver: { id: g.userId, name: 'Esi Darko', plate: g.plate },
      truckAt: { position: { lat: expect.any(Number), lng: expect.any(Number) } },
    });
    expect((await customer.as.get('/customers/me/notifications').expect(200)).body).toContainEqual(
      expect.objectContaining({ title: 'Esi Darko is on the way' }),
    );
    const events = (given.body as { events: { text: string }[] }).events;
    expect(events.map((e) => e.text)).toContain('Given to Esi Darko by Abena Dispatcher');
    expect(await offerOf(g)).toBeNull();
    await staff
      .post(`/admin/bookings/${id}/assign`)
      .send({ driverId: g.userId })
      .expect(409, { code: 'SAME_DRIVER' });

    const live = (await staff.get('/admin/live/trucks').expect(200)).body as {
      trucks: {
        driver: { id: string };
        status: string;
        positionCheck: string;
        trip?: { id: string };
      }[];
    };
    expect(live.trucks.find((t) => t.driver.id === g.userId)).toMatchObject({
      status: 'to_pickup',
      positionCheck: 'ok',
      trip: { id },
    });
    expect(live.trucks.find((t) => t.driver.id === offlineDriver.userId)).toBeUndefined();

    // The driver given the load is told by push and in the list (D-058)…
    const told = (await g.as.get('/drivers/me/notifications').expect(200)).body as {
      title: string;
      link: unknown;
    }[];
    expect(told).toContainEqual(
      expect.objectContaining({ title: 'Our team gave you a load', link: '/trip' }),
    );

    await customer.as.post(`/trips/${id}/cancel`).send({}).expect(200);
    // …and when the customer cancels.
    expect((await g.as.get('/drivers/me/notifications').expect(200)).body).toContainEqual(
      expect.objectContaining({
        title: 'The customer cancelled the trip',
        body: `Trip ${id} is off. You can take new loads.`,
        link: '/',
      }),
    );
    await g.as.post('/drivers/me/offline').expect(200);
    await h.as.post('/drivers/me/offline').expect(200);
  });

  it('shows customers free trucks nearby, blurred, with ids that change', async () => {
    const type = await truckType('Test dispatch nearby');
    const j = await driver(type, 'Nearby Driver');
    await online(j, { latitude: 5.55684, longitude: -0.22538 });
    const look = async () =>
      (
        (
          await customer.as
            .get(`/trucks/nearby?lat=${ABOSSEY.latitude}&lng=${ABOSSEY.longitude}`)
            .expect(200)
        ).body as {
          id: string;
          truckTypeId: string;
          coord: { latitude: number; longitude: number };
        }[]
      ).filter((t) => t.truckTypeId === type);
    const [one] = await look();
    const [two] = await look();
    expect(one.coord).toEqual({ latitude: 5.557, longitude: -0.225 });
    expect(one.id).not.toBe(two.id);
    await customer.as.get('/trucks/nearby?lat=51.5&lng=-0.12').expect(200, []);
    await j.as.post('/drivers/me/offline').expect(200);
    expect(await look()).toEqual([]);
  });
});
