import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { createTestApp } from '../setup/app.js';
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
  heading: 90,
  speed: 5,
  at: new Date(Date.now() - agoSec * 1000).toISOString(),
});

let ipCount = 0;
const nextIp = () => `10.6.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
let opCount = 0;
const op = () => `st-test-${Date.now().toString(36)}-${opCount++}`;
const meta = (extra: object = {}) => ({ opId: op(), at: new Date().toISOString(), ...extra });

/** A small JPEG-looking file and what a step says about it. */
function photo(kind: 'loading_on_truck' | 'loading_tied_down' | 'delivery') {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2048)]);
  return {
    bytes,
    info: {
      id: `ev-test-${randomBytes(4).toString('hex')}`,
      kind,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      takenAt: new Date().toISOString(),
      bytes: bytes.length,
    },
  };
}
const SIGNATURE = 'M10.0 20.0 L30.5 40.0 L50.0 25.5';

/** The trip (Phase 4 step 4, D-053): every step checked by the server, photos, cash, ratings, chat. */
describe('trip (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const full = `Test trip ${randomBytes(3).toString('hex')}`;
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

  async function book(who: SignedInUser, typeId: string) {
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
        quotedTotal: q.prices[typeId].total,
      })
      .expect(201);
    return res.body.bookingId as string;
  }

  /** A customer, a driver 500 m from the pickup, and the load accepted. */
  async function onTrip(name: string) {
    const type = await truckType();
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const d = await driver(type, name);
    await d.as
      .post('/drivers/me/online')
      .send({ position: point(north(0.5), 5) })
      .expect(200);
    const id = await book(customer, type);
    const offer = (await d.as.get('/drivers/me/offer').expect(200)).body as { id: string };
    await d.as.post(`/offers/${offer.id}/accept`).expect(200);
    return { customer, d, id };
  }

  const kinds = async (id: string) =>
    (
      await ctx.prisma.bookingEvent.findMany({
        where: { booking: { number: Number(id.slice(3)) } },
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      })
    ).map((e) => e.kind);

  async function sendPhoto(d: SignedInUser, p: ReturnType<typeof photo>) {
    const link = (await d.as.post('/drivers/me/trip/evidence').send(p.info).expect(200)).body as {
      url: string;
      headers: Record<string, string>;
    };
    expect(link.url).toMatch(/^\/api\/v1\/trip-photos\//);
    await request(ctx.http)
      .put(link.url)
      .set('Content-Type', 'image/jpeg')
      .set(link.headers)
      .send(p.bytes)
      .expect(200, { ok: true });
    await d.as.post(`/drivers/me/trip/evidence/${p.info.id}/uploaded`).expect(200, { ok: true });
    return link;
  }

  it('runs a whole trip: arrive, PIN and photos, delivery, cash, ratings and chat', async () => {
    const { customer, d, id } = await onTrip('Driver Whole Trip');

    // 500 m away is not "arrived".
    const far = await d.as.post('/drivers/me/trip/arrive').send(meta()).expect(409);
    expect(far.body).toMatchObject({ code: 'NOT_THERE', metresAway: 500 });

    // At the pickup (a short drive: the server believes it), arriving works once.
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(ABOSSEY)] })
      .expect(200);
    const arrive = meta();
    const at = await d.as.post('/drivers/me/trip/arrive').send(arrive).expect(200);
    expect(at.body).toMatchObject({
      id,
      status: 'at_pickup',
      freeLoadingEndsAt: expect.any(String),
    });
    const again = await d.as.post('/drivers/me/trip/arrive').send(arrive).expect(200);
    expect(again.body.status).toBe('at_pickup');
    expect((await kinds(id)).filter((k) => k === 'arrived_pickup')).toHaveLength(1);

    // The customer sees it, and says loading is done (safe twice).
    const seen = await customer.as.get(`/trips/${id}`).expect(200);
    expect(seen.body).toMatchObject({ status: 'at_pickup', arrivedAt: expect.any(String) });
    const pin = seen.body.pin as string;
    await customer.as.post(`/trips/${id}/loading-done`).expect(200, { ok: true });
    await customer.as.post(`/trips/${id}/loading-done`).expect(200, { ok: true });

    // Chat both ways while the trip is on.
    await customer.as.post(`/trips/${id}/messages`).send({ text: 'Blue gate' }).expect(201);
    const msg = await d.as.post('/drivers/me/trip/messages').send({ text: 'I see it' }).expect(201);
    expect(msg.body).toMatchObject({ from: 'me', text: 'I see it' });
    const chat = (await d.as.get('/drivers/me/trip/messages').expect(200)).body as {
      from: string;
      text: string;
    }[];
    expect(chat.map((m) => [m.from, m.text])).toEqual([
      ['customer', 'Blue gate'],
      ['me', 'I see it'],
    ]);
    const theirs = (await customer.as.get(`/trips/${id}/messages`).expect(200)).body;
    expect(theirs[1]).toMatchObject({ from: 'driver', text: 'I see it' });

    // Start: two photos, then the PIN. Three wrong PINs lock it.
    const onTruck = photo('loading_on_truck');
    const tied = photo('loading_tied_down');
    const photos = [onTruck.info, tied.info];
    const wrong = pin === '0000' ? '1111' : '0000';
    await d.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin, photos: [onTruck.info] }))
      .expect(422, { code: 'PHOTOS_MISSING' });
    await d.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin: wrong, photos }))
      .expect(422, { code: 'PIN_WRONG', triesLeft: 2 });
    await d.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin: wrong, photos }))
      .expect(422, { code: 'PIN_WRONG', triesLeft: 1 });
    await d.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin: wrong, photos }))
      .expect(423, { code: 'PIN_LOCKED' });
    await d.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin, photos }))
      .expect(423, { code: 'PIN_LOCKED' });

    // Support unlocks it (audited), and the right PIN starts the trip.
    const viewer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['bookings.view'] }),
    );
    await viewer.post(`/admin/bookings/${id}/unlock-pin`).expect(403);
    const staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        permissions: ['bookings.view', 'bookings.assign'],
        name: 'Ama Support',
      }),
    );
    const locked = await staff.get(`/admin/bookings/${id}`).expect(200);
    expect(locked.body.pinLocked).toBe(true);
    const unlocked = await staff.post(`/admin/bookings/${id}/unlock-pin`).expect(200);
    expect(unlocked.body.pinLocked).toBeUndefined();
    await staff.post(`/admin/bookings/${id}/unlock-pin`).expect(409, { code: 'NOT_LOCKED' });
    const moving = await d.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin, photos }))
      .expect(200);
    expect(moving.body).toMatchObject({
      status: 'in_transit',
      remaining: [expect.anything(), COMMUNITY_1],
    });

    // The photos follow by their links; a different file is refused.
    const forged = { ...photo('loading_on_truck'), info: { ...onTruck.info } };
    const link = (await d.as.post('/drivers/me/trip/evidence').send(onTruck.info).expect(200))
      .body as { url: string; headers: Record<string, string> };
    await request(ctx.http)
      .put(link.url)
      .set('Content-Type', 'image/jpeg')
      .set(link.headers)
      .send(forged.bytes)
      .expect(422, { code: 'PHOTO_CHANGED' });
    await request(ctx.http)
      .put(link.url)
      .set('Content-Type', 'image/jpeg')
      .set('X-Upload-Token', '1.abc')
      .send(onTruck.bytes)
      .expect(403, { code: 'LINK_ENDED' });
    await d.as
      .post(`/drivers/me/trip/evidence/${onTruck.info.id}/uploaded`)
      .expect(409, { code: 'NOT_UPLOADED' });
    await sendPhoto(d, onTruck);
    await sendPhoto(d, tied);
    const withPhotos = await customer.as.get(`/trips/${id}`).expect(200);
    expect(withPhotos.body.loadingPhotos).toEqual([
      { label: 'Goods on the truck', url: expect.stringContaining('http') },
      { label: 'Load tied down', url: expect.stringContaining('http') },
    ]);
    expect(withPhotos.body.status).toBe('in_transit');
    const active = (await customer.as.get('/trips?scope=active').expect(200)).body;
    expect(active).toEqual([
      expect.objectContaining({ id, listStatus: 'active', tripStatus: 'in_transit' }),
    ]);

    // Arriving at the drop-off without internet: accepted with its time, flagged as far.
    const offline = new Date(Date.now() - 60_000).toISOString();
    const drop = await d.as
      .post('/drivers/me/trip/arrive')
      .send(meta({ at: offline, queued: true, position: { ...north(3), accuracy: 12 } }))
      .expect(200);
    expect(drop.body.status).toBe('at_dropoff');
    const arrivedDrop = await ctx.prisma.bookingEvent.findFirstOrThrow({
      where: { booking: { number: Number(id.slice(3)) }, kind: 'arrived_dropoff' },
    });
    expect(arrivedDrop).toMatchObject({
      queued: true,
      flag: expect.stringContaining('from the pin'),
    });
    // A phone time before the trip's last step (here the start) is taken as that step's time.
    const started = await ctx.prisma.booking.findUniqueOrThrow({
      where: { number: Number(id.slice(3)) },
    });
    expect(arrivedDrop.at.toISOString()).toBe(started.loadedAt!.toISOString());
    expect(started.arrivedDropoffAt!.getTime()).toBeGreaterThan(Date.parse(offline));

    // Push-only news (D-058): the customer heard about the arrivals, the start and the
    // driver's chat line; the driver heard the customer's line. None of it is in a list.
    const bookingId = started.id;
    const sent = await ctx.prisma.notification.findMany({
      where: { dedupeKey: { in: [`arrived:${bookingId}:pickup`, `started:${bookingId}`] } },
      select: { kind: true, title: true, body: true, expiresAt: true, tripRef: true },
    });
    expect(sent).toHaveLength(2);
    // One slot per trip on the phone (Spec §21): each step names its trip.
    for (const n of sent) expect(n.tripRef).toBe(id);
    expect(sent.map((n) => n.kind).sort()).toEqual(['driver_arrived', 'trip_started']);
    expect(sent.find((n) => n.kind === 'trip_started')).toMatchObject({
      title: 'Your goods are on the way',
      body: expect.stringMatching(/^Driver left Abossey Okai for /),
    });
    for (const n of sent) expect(n.expiresAt).toBeInstanceOf(Date);
    const dropArrived = await ctx.prisma.notification.findFirst({
      where: { dedupeKey: `arrived:${bookingId}:dropoff` },
    });
    expect(dropArrived).toMatchObject({
      kind: 'driver_arrived',
      title: 'Driver is at the drop-off',
      tripRef: id,
    });
    const chats = await ctx.prisma.notification.findMany({
      where: {
        kind: 'chat_message',
        dedupeKey: { startsWith: 'chat:' },
        userId: { in: [customer.userId, d.userId] },
      },
      select: { userId: true, title: true, body: true, tripRef: true },
    });
    expect(chats).toEqual(
      expect.arrayContaining([
        { userId: d.userId, title: expect.any(String), body: 'Blue gate', tripRef: id },
        { userId: customer.userId, title: 'Driver', body: 'I see it', tripRef: id },
      ]),
    );
    const customerList = (await customer.as.get('/customers/me/notifications').expect(200))
      .body as { title: string }[];
    expect(customerList.map((n) => n.title)).not.toContain('Your goods are on the way');
    const driverList = (await d.as.get('/drivers/me/notifications').expect(200)).body as {
      body: string;
    }[];
    expect(driverList.map((n) => n.body)).not.toContain('Blue gate');

    // Proof of delivery, then the cash from both sides.
    const proof = photo('delivery');
    await customer.as.post(`/trips/${id}/cash-paid`).expect(409, { code: 'WRONG_STATE' });
    const collect = await d.as
      .post('/drivers/me/trip/deliver')
      .send(meta({ receivedBy: 'Kwame Asante', photo: proof.info, signature: SIGNATURE }))
      .expect(200);
    expect(collect.body.status).toBe('collect');
    const [news] = (await customer.as.get('/customers/me/notifications').expect(200)).body as {
      title: string;
      link?: object;
    }[];
    expect(news).toMatchObject({
      title: expect.stringMatching(/^Your goods arrived in /),
      // The live screen takes them to the cash step, or the receipt once paid.
      link: { pathname: '/trip/[id]', params: { id } },
    });
    await sendPhoto(d, proof);
    await customer.as
      .post(`/trips/${id}/rating`)
      .send({ stars: 5, tags: [], comment: '' })
      .expect(409, {
        code: 'WRONG_STATE',
      });
    await customer.as.post(`/trips/${id}/cash-paid`).expect(200, { ok: true });
    const done = await d.as.post('/drivers/me/trip/cash').send(meta()).expect(200);
    expect(done.body).toMatchObject({ status: 'done', rated: false });
    const paid = await customer.as.get(`/trips/${id}`).expect(200);
    expect(paid.body).toMatchObject({
      status: 'paid',
      delivery: { receivedBy: 'Kwame Asante', photoUrl: expect.stringContaining('http') },
    });

    // The chat closes with the trip.
    await customer.as
      .post(`/trips/${id}/messages`)
      .send({ text: 'Thanks' })
      .expect(409, { code: 'CHAT_CLOSED' });

    // Ratings: whole stars, once each; a phone number holds the review.
    await customer.as
      .post(`/trips/${id}/rating`)
      .send({ stars: 6, tags: [], comment: '' })
      .expect(422, { code: 'BAD_STARS' });
    const rated = await customer.as
      .post(`/trips/${id}/rating`)
      .send({ stars: 5, tags: ['On time'], comment: 'Call him on 024 412 3456' })
      .expect(200);
    expect(rated.body).toEqual({ review: 'held' });
    await customer.as
      .post(`/trips/${id}/rating`)
      .send({ stars: 4, tags: [], comment: '' })
      .expect(409, { code: 'ALREADY_RATED' });
    const rateStep = meta({ stars: 4, tags: ['Ready on time'], comment: '' });
    await d.as.post('/drivers/me/trip/rating').send(rateStep).expect(200, { ok: true });
    await d.as.post('/drivers/me/trip/rating').send(rateStep).expect(200, { ok: true }); // repeat
    expect((await d.as.get('/drivers/me/trip').expect(200)).text).toBe('');

    const after = await customer.as.get(`/trips/${id}`).expect(200);
    expect(after.body).toMatchObject({ rating: 5, driver: { rating: 5, tripCount: 1 } });
    const past = (await customer.as.get('/trips?scope=past').expect(200)).body;
    expect(past).toEqual([
      expect.objectContaining({ id, listStatus: 'delivered', total: after.body.price.total }),
    ]);

    // The driver's past trips, and the admin trip page in words.
    const driverPast = (await d.as.get('/drivers/me/trips').expect(200)).body;
    expect(driverPast[0]).toMatchObject({
      id,
      status: 'completed',
      customerName: expect.any(String),
    });
    const one = await d.as.get(`/drivers/me/trips/${id}`).expect(200);
    expect(one.body.deliveryPhotoUrl).toContain('http');
    const page = await staff.get(`/admin/bookings/${id}`).expect(200);
    const words = (page.body.events as { text: string }[]).map((e) => e.text);
    expect(words).toEqual(
      expect.arrayContaining([
        'The driver arrived at the pickup',
        'Loading PIN locked after three wrong tries',
        'Loading PIN unlocked by Ama Support',
        'Loaded; on the way to the drop-off',
        'Delivered; received by Kwame Asante',
        'The driver confirmed the cash; trip completed',
      ]),
    );
    expect(page.body.status).toBe('delivered');
    expect(await kinds(id)).toEqual(
      expect.arrayContaining([
        'loading_done',
        'pin_wrong',
        'pin_locked',
        'customer_paid',
        'completed',
      ]),
    );
  });

  it('charges waiting past the free loading time and gives it to the driver', async () => {
    const { customer, d, id } = await onTrip('Driver Waiting');
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(ABOSSEY)] })
      .expect(200);
    // The truck arrived 42 minutes ago (30 are free). The trip's events cannot be
    // changed afterwards, so the arrival is written as it would have been then.
    const number = Number(id.slice(3));
    const before = await ctx.prisma.booking.findUniqueOrThrow({ where: { number } });
    const ago = new Date(Date.now() - 42 * 60_000 - 20_000);
    await ctx.prisma.booking.update({
      where: { number },
      data: { status: 'arrived_pickup', arrivedPickupAt: ago },
    });
    await ctx.prisma.bookingEvent.create({
      data: {
        bookingId: before.id,
        kind: 'arrived_pickup',
        actorType: 'driver',
        actorId: d.userId,
        at: ago,
        receivedAt: ago,
      },
    });
    const running = await customer.as.get(`/trips/${id}`).expect(200);
    expect(running.body.price.waitingFee).toBe(12);

    const pin = running.body.pin as string;
    const photos = [photo('loading_on_truck').info, photo('loading_tied_down').info];
    const trip = await d.as.post('/drivers/me/trip/start').send(meta({ pin, photos })).expect(200);
    const b = await ctx.prisma.booking.findUniqueOrThrow({ where: { number } });
    expect(b.waitingFeeP).toBe(1200);
    expect(b.totalP).toBe(before.totalP + 1200);
    expect(trip.body.price.total * 100).toBe(b.totalP);
    expect(trip.body.price.keep * 100 - before.subtotalP).toBe(
      1200 - Math.round((before.subtotalP * before.feeBasisPoints) / 10_000),
    );
  });

  it('accepts a PIN typed without internet but flags a wrong one; a step sent twice counts once', async () => {
    const { customer, d, id } = await onTrip('Driver Offline Pin');
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(ABOSSEY)] })
      .expect(200);
    await d.as.post('/drivers/me/trip/arrive').send(meta()).expect(200);
    const pin = (await customer.as.get(`/trips/${id}`).expect(200)).body.pin as string;
    const photos = [photo('loading_on_truck').info, photo('loading_tied_down').info];
    const step = meta({ pin: pin === '0000' ? '1111' : '0000', photos, queued: true });
    await d.as.post('/drivers/me/trip/start').send(step).expect(200);
    await d.as.post('/drivers/me/trip/start').send(step).expect(200);
    const loaded = await ctx.prisma.bookingEvent.findMany({
      where: { booking: { number: Number(id.slice(3)) }, kind: 'loaded' },
    });
    expect(loaded).toHaveLength(1);
    expect(loaded[0].flag).toBe('Started without internet with a wrong PIN');

    // Reports to support, and steps out of order.
    await d.as
      .post('/drivers/me/trip/no-pay')
      .send({ reason: 'no_cash' })
      .expect(409, { code: 'WRONG_STATE' });
    await d.as.post('/drivers/me/trip/cash').send(meta()).expect(409, { code: 'WRONG_STATE' });
    await customer.as
      .post(`/trips/${id}/share`)
      .send({ name: 'Efua Mensah', phone: '+233244000111' })
      .expect(200, { ok: true });
    expect(ctx.sms.lastMessageTo('+233244000111')).toContain(id);
    const t = (await d.as.get('/drivers/me/trip').expect(200)).body;
    expect(t.receiver).toMatchObject({ name: 'Efua Mensah', phone: '+233244000111' });
  });

  it('keeps trips private and the load issue with support', async () => {
    const { d, id } = await onTrip('Driver Private');
    const stranger = await phoneSignIn(ctx, nextIp(), 'customer');
    await stranger.as.get(`/trips/${id}/messages`).expect(404);
    await stranger.as.post(`/trips/${id}/loading-done`).expect(404);
    await stranger.as
      .post(`/trips/${id}/rating`)
      .send({ stars: 5, tags: [], comment: '' })
      .expect(404);
    await d.as.post('/drivers/me/trip/load-issue').send({ reason: 'too_heavy' }).expect(200);
    await d.as.post('/drivers/me/trip/load-issue').send({ reason: 'too_heavy' }).expect(200);
    const issues = await ctx.prisma.bookingEvent.findMany({
      where: { booking: { number: Number(id.slice(3)) }, kind: 'load_issue_reported' },
    });
    expect(issues).toHaveLength(1);
    // Another driver has no trip to step on.
    const other = await phoneSignIn(ctx, nextIp(), 'driver');
    await other.as.post('/drivers/me/trip/arrive').send(meta()).expect(409, { code: 'NO_TRIP' });
  });
});
