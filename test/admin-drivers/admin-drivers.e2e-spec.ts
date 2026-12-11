import { randomBytes, randomUUID } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { eventually } from '../setup/wait.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { inDays, registeredDriver, uniquePlate } from '../setup/drivers.js';
import { DispatchService } from '../../src/dispatch/dispatch.service.js';

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const near = (km: number) => ({ latitude: ABOSSEY.latitude + km * 0.009, longitude: -0.2253 });
const place = (title: string, coord: { latitude: number; longitude: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});
const point = (c: { latitude: number; longitude: number }) => ({
  ...c,
  accuracy: 10,
  heading: 90,
  speed: 5,
  at: new Date(Date.now() - 5000).toISOString(),
});
const key = () => `k_${randomBytes(9).toString('base64url')}`;

let ipCount = 0;
const nextIp = () => `10.31.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;

type Row = { id: string; status: string };
const ids = (res: { body: unknown }) => (res.body as { rows: Row[] }).rows.map((r) => r.id);

/** Admin Drivers (D-030): the list, one driver, blocking and unblocking. */
describe('admin drivers (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let support: Awaited<ReturnType<typeof staffSignIn>>;
  let viewer: Awaited<ReturnType<typeof staffSignIn>>;
  let customer: SignedInUser;
  let typeId: string;
  // Starts with a letter and is unique to this run: searches find only these drivers.
  const tag = `z${randomUUID().slice(0, 6)}`;

  /** A truck type only this file uses, so other test files never see these drivers. */
  async function truckType() {
    const name = `Test admin drivers ${randomBytes(3).toString('hex')}`;
    const t = await ctx.prisma.truckType.create({
      data: {
        name,
        nameKey: name.toLowerCase(),
        category: 'towing',
        canCarry: 'One broken-down car',
        goodFor: 'Tests',
        art: 'flatbed',
        hidden: false,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    return t.id;
  }

  /** An approved driver with a truck and dated papers, signed in to the driver app. */
  async function driver(first: string, papers = { licence: 400, roadworthy: 200, insurance: 300 }) {
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    const plate = uniquePlate().replace(/\s/g, '');
    const v = await ctx.prisma.vehicle.create({
      data: {
        truckTypeId: typeId,
        plate,
        activePlate: plate.replace(/-/g, ''),
        year: 2018,
        colour: 'White',
        maxLoadKg: 1500,
        owner: 'driver',
        maxDistanceKm: 300,
        cargoTypes: ['general', 'building'],
        capabilitiesVerifiedAt: new Date(),
      },
    });
    const fullName = `${first} ${tag}`;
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
          create: { maxHours: 8, journeyTypes: ['local', 'intercity'], regions: [], routes: '' },
        },
        papers: {
          create: [
            { paper: 'ghana_card', verdict: 'ok' },
            { paper: 'licence', verdict: 'ok', endsOn: new Date(inDays(papers.licence)) },
            {
              paper: 'roadworthy',
              verdict: 'ok',
              vehicleId: v.id,
              endsOn: new Date(inDays(papers.roadworthy)),
            },
            {
              paper: 'insurance',
              verdict: 'ok',
              vehicleId: v.id,
              endsOn: new Date(inDays(papers.insurance)),
            },
          ],
        },
      },
    });
    return { ...d, plate, vehicleId: v.id, name: fullName };
  }

  const online = (d: SignedInUser, at = near(1)) =>
    d.as
      .post('/drivers/me/online')
      .send({ position: point(at) })
      .expect(200);

  async function book() {
    const q = (
      await customer.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 }).expect(200)
    ).body as { prices: Record<string, { total: number }>; quoteId: string };
    const res = await customer.as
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

  const offerOf = async (d: SignedInUser) => {
    const r = await d.as.get('/drivers/me/offer').expect(200);
    return r.text ? (r.body as { id: string }) : null;
  };

  let onTrip: Awaited<ReturnType<typeof driver>>;
  let free: Awaited<ReturnType<typeof driver>>;
  let resting: Awaited<ReturnType<typeof driver>>;
  let tripId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    const s = await createStaff(ctx, {
      permissions: ['drivers.view', 'drivers.block'],
      role: 'support',
      name: 'Esi Nyarko',
    });
    const v = await createStaff(ctx, { permissions: ['drivers.view'] });
    support = await staffSignIn(ctx, nextIp(), s);
    viewer = await staffSignIn(ctx, nextIp(), v);
    customer = await phoneSignIn(ctx, nextIp(), 'customer');
    typeId = await truckType();

    // One driver takes a load (on a trip), one is online and free, one is offline.
    onTrip = await driver('Kwame');
    await online(onTrip);
    tripId = await book();
    // Dispatch may retry its first step a few seconds later on a busy database.
    const offer = await eventually(() => offerOf(onTrip));
    await onTrip.as.post(`/offers/${offer!.id}/accept`).expect(200);
    free = await driver('Ibrahim');
    await online(free, near(2));
    resting = await driver('Peter');
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('needs drivers.view to look and drivers.block to block, and records refusals', async () => {
    const outsider = await createStaff(ctx, { permissions: ['customers.view'] });
    const as = await staffSignIn(ctx, nextIp(), outsider);
    await as.get('/admin/drivers').expect(403, { code: 'NOT_ALLOWED' });
    await as.get(`/admin/drivers/${free.userId}`).expect(403);
    const record = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'access.denied', staffId: outsider.id },
    });
    expect(record).toMatchObject({ security: true, reason: 'Needs drivers.view' });

    await viewer
      .post(`/admin/drivers/${free.userId}/block`)
      .send({ length: '7d', reason: 'x' })
      .expect(403);
    await viewer.delete(`/admin/drivers/${free.userId}/block`).expect(403);
  });

  it('lists approved drivers on a trip, online, then offline, with filters and search', async () => {
    const all = await viewer.get(`/admin/drivers?q=${tag}`).expect(200);
    expect(all.body).toEqual({
      total: 3,
      rows: [
        {
          id: onTrip.userId,
          name: onTrip.name,
          truck: expect.stringMatching(/^Test admin drivers/),
          plate: onTrip.plate,
          score: 0,
          trips: 0,
          status: 'on_trip',
        },
        expect.objectContaining({ id: free.userId, status: 'online' }),
        expect.objectContaining({ id: resting.userId, status: 'offline' }),
      ],
    });

    // "Online" includes drivers on a trip.
    const on = await viewer.get(`/admin/drivers?q=${tag}&status=online`).expect(200);
    expect(ids(on)).toEqual([onTrip.userId, free.userId]);
    const off = await viewer.get(`/admin/drivers?q=${tag}&status=offline`).expect(200);
    expect(ids(off)).toEqual([resting.userId]);
    const towing = await viewer.get(`/admin/drivers?q=${tag}&truck=towing&limit=1`).expect(200);
    expect(towing.body.total).toBe(3);
    expect(ids(towing)).toHaveLength(1);
    const light = await viewer.get(`/admin/drivers?q=${tag}&truck=light`).expect(200);
    expect(light.body).toEqual({ rows: [], total: 0 });

    // By name, and by plate written with spaces or a dash.
    const byName = await viewer.get(`/admin/drivers?q=peter ${tag}`).expect(200);
    expect(ids(byName)).toEqual([resting.userId]);
    const typed = `${resting.plate.slice(0, 2).toLowerCase()} ${resting.plate.slice(2)}`;
    const byPlate = await viewer.get(`/admin/drivers?q=${encodeURIComponent(typed)}`).expect(200);
    expect(ids(byPlate)).toEqual([resting.userId]);

    await viewer.get('/admin/drivers?status=busy').expect(400);
  });

  it('leaves out drivers still waiting for approval', async () => {
    const { driver: waiting } = await registeredDriver(ctx, nextIp());
    const res = await viewer.get('/admin/drivers?q=Kofi Boateng&limit=100').expect(200);
    expect(ids(res)).not.toContain(waiting.userId);
    await viewer.get(`/admin/drivers/${waiting.userId}`).expect(404);
    await viewer.get(`/admin/drivers/${randomUUID()}`).expect(404);
    await viewer.get('/admin/drivers/not-an-id').expect(400);
  });

  it('shows one driver: phone, trip, papers, complaints and a truck flag', async () => {
    const d = await driver('Musah', { licence: 5, roadworthy: -2, insurance: 30 });
    // A renewed insurance photo waits for an admin.
    await ctx.prisma.paperRenewal.create({
      data: {
        driverId: d.userId,
        paper: 'insurance',
        endsOn: new Date(inDays(400)),
        storageKey: `test/${randomUUID()}`,
        contentType: 'image/jpeg',
        sizeBytes: 4096,
        sha256: 'a'.repeat(64),
      },
    });
    const category = await ctx.prisma.complaintCategory.findUniqueOrThrow({
      where: { id: 'missing-goods' },
    });
    const complaint = await ctx.prisma.complaint.create({
      data: {
        fromId: customer.userId,
        fromRole: 'customer',
        aboutId: d.userId,
        aboutRole: 'driver',
        categoryId: category.id,
        title: 'A box was missing',
        description: 'A box was missing at the drop-off.',
      },
    });
    await ctx.prisma.complaint.create({
      data: {
        fromId: customer.userId,
        fromRole: 'customer',
        aboutId: d.userId,
        aboutRole: 'driver',
        categoryId: category.id,
        title: 'Old one',
        description: 'Sorted out.',
        status: 'resolved',
      },
    });
    await ctx.prisma.vehicleFlag.create({
      data: { vehicleId: d.vehicleId, reason: 'Brakes reported soft.', complaintId: complaint.id },
    });

    const res = await viewer.get(`/admin/drivers/${d.userId}`).expect(200);
    expect(res.body).toEqual({
      id: d.userId,
      name: d.name,
      phone: d.phone,
      status: 'offline',
      score: 0,
      trips: 0,
      completedPct: 0,
      completedTargetPct: 90,
      earnedLast7Days: 0,
      complaints: { open: 1, latest: `Open, ${category.label.toLowerCase()}` },
      truck: {
        type: expect.stringMatching(/^Test admin drivers/),
        art: 'flatbed',
        plate: d.plate,
        canCarry: 'One broken-down car',
      },
      papers: [
        { id: 'ghana-card', title: 'Ghana Card', endsOn: null, state: 'valid' },
        { id: 'licence', title: 'Driver licence', endsOn: inDays(5), state: 'ends_soon' },
        { id: 'roadworthy', title: 'Roadworthy', endsOn: inDays(-2), state: 'ended' },
        { id: 'insurance', title: 'Insurance', endsOn: inDays(30), state: 'checking' },
      ],
      truckFlag: {
        plate: d.plate,
        reason: 'Brakes reported soft.',
        by: 'TON X',
        at: expect.any(String),
        complaintRef: String(complaint.reference),
      },
    });

    const busy = await viewer.get(`/admin/drivers/${onTrip.userId}`).expect(200);
    expect(busy.body).toMatchObject({ status: 'on_trip', tripId });
  });

  it('counts trips, score and the last 7 days from finished trips', async () => {
    const d = await driver('Yaw');
    await online(d, near(3));
    const id = await book();
    // The nearest free driver gets the offer first; Ibrahim skips so Yaw can take it.
    for (let i = 0; i < 3; i++) {
      const theirs = await offerOf(free);
      if (theirs) await free.as.post(`/offers/${theirs.id}/skip`).expect(200);
      const mine = await offerOf(d);
      if (mine) {
        await d.as.post(`/offers/${mine.id}/accept`).expect(200);
        break;
      }
    }
    const b = await ctx.prisma.booking.findUniqueOrThrow({
      where: { number: Number(id.slice(3)) },
    });
    expect(b.driverId).toBe(d.userId);
    // Finished and paid; the customer gave 4 stars.
    const now = new Date();
    await ctx.prisma.booking.update({
      where: { id: b.id },
      data: {
        status: 'completed',
        arrivedPickupAt: now,
        loadedAt: now,
        arrivedDropoffAt: now,
        deliveredAt: now,
        receivedBy: 'Ama',
        signature: 'M0 0 L10 10',
        customerPaidAt: now,
        completedAt: now,
      },
    });
    await ctx.prisma.rating.create({
      data: {
        bookingId: b.id,
        direction: 'customer_to_driver',
        reviewerId: customer.userId,
        revieweeId: d.userId,
        stars: 4,
      },
    });

    const keep = (b.subtotalP - Math.round((b.subtotalP * b.feeBasisPoints) / 10_000)) / 100;
    const res = await viewer.get(`/admin/drivers/${d.userId}`).expect(200);
    expect(res.body).toMatchObject({
      status: 'online',
      score: 4,
      trips: 1,
      completedPct: 100,
      earnedLast7Days: keep,
    });
    const list = await viewer.get(`/admin/drivers?q=yaw ${tag}`).expect(200);
    expect(list.body.rows).toEqual([
      expect.objectContaining({ id: d.userId, score: 4, trips: 1, status: 'online' }),
    ]);
  });

  it('blocks a free driver: offline now, no loads, cannot go online, recorded', async () => {
    const empty = await support
      .post(`/admin/drivers/${free.userId}/block`)
      .send({ length: '7d', reason: '   ' })
      .expect(422);
    expect(empty.body.code).toBe('REASON_NEEDED');

    const res = await support
      .post(`/admin/drivers/${free.userId}/block`)
      .send({ length: '7d', reason: 'Two customers reported rude language.' })
      .expect(200);
    expect(res.body).toMatchObject({
      status: 'blocked',
      block: {
        length: '7d',
        reason: 'Two customers reported rude language.',
        by: 'Esi Nyarko',
        at: expect.any(String),
      },
    });
    expect(res.body.tripId).toBeUndefined();
    const days = (new Date(res.body.block.until).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(7);

    // The block eligibility reads: a staff block on the driver side.
    const block = await ctx.prisma.accountBlock.findFirstOrThrow({
      where: { userId: free.userId },
    });
    expect(block).toMatchObject({ scope: 'driver', length: 'days_7', liftedAt: null });
    const p = await ctx.prisma.driverPresence.findUniqueOrThrow({
      where: { driverId: free.userId },
    });
    expect(p).toMatchObject({ online: false, lat: null, offerId: null });

    const again = await support
      .post(`/admin/drivers/${free.userId}/block`)
      .send({ length: 'review', reason: 'Again' })
      .expect(409);
    expect(again.body.code).toBe('ALREADY_BLOCKED');

    // The driver is told at once, always (essential): how long, never the reason.
    const told = await ctx.prisma.notification.findMany({
      where: { userId: free.userId, app: 'driver', kind: 'driver_blocked' },
      include: { deliveries: true },
    });
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      topic: 'essential',
      title: 'You cannot take loads for now',
      link: { pathname: '/blocked' },
    });
    expect(told[0].body).toMatch(
      /^Our team blocked your account for 7 days, until \w{3} \d{1,2} \w{3}\. Open TON X/,
    );
    expect(told[0].body).not.toContain('rude');
    expect(told[0].deliveries.map((d) => d.channel)).toEqual(['push']);
    const list = (await free.as.get('/drivers/me/notifications').expect(200)).body as {
      title: string;
      link: string | null;
    }[];
    expect(list).toContainEqual(
      expect.objectContaining({ title: 'You cannot take loads for now', link: '/blocked' }),
    );

    const goOnline = await free.as
      .post('/drivers/me/online')
      .send({ position: point(near(2)) })
      .expect(403);
    expect(goOnline.body).toMatchObject({
      code: 'BLOCKED',
      reason: 'Two customers reported rude language.',
    });

    // Even with the phone still online (as after a trip), no load is offered.
    await ctx.prisma.$executeRaw`
      UPDATE driver_presence SET online = true, online_since = now(), lat = ${near(2).latitude},
        lng = ${near(2).longitude},
        location = ST_SetSRID(ST_MakePoint(${near(2).longitude}, ${near(2).latitude}), 4326)::geography,
        accuracy_m = 10, located_at = now(), received_at = now()
      WHERE driver_id = ${free.userId}::uuid`;
    const load = await book();
    expect(await offerOf(free)).toBeNull();
    const offered = await ctx.prisma.bookingOffer.count({
      where: { booking: { number: Number(load.slice(3)) }, driverId: free.userId },
    });
    expect(offered).toBe(0);
    await customer.as.post(`/bookings/${load}/cancel`).send({}).expect(200);

    const listed = await viewer.get(`/admin/drivers?q=${tag}&status=blocked`).expect(200);
    expect(ids(listed)).toEqual([free.userId]);

    const record = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'driver.blocked', driverId: free.userId },
    });
    expect(record).toMatchObject({
      category: 'account',
      reason: 'Two customers reported rude language.',
      staffId: expect.any(String),
      resourceName: free.name,
    });
  });

  it('blocks a driver on a trip without cancelling it: the trip finishes', async () => {
    const res = await support
      .post(`/admin/drivers/${onTrip.userId}/block`)
      .send({ length: 'review', reason: 'Check the licence in person.' })
      .expect(200);
    expect(res.body).toMatchObject({
      status: 'blocked',
      tripId,
      block: { length: 'review', until: null },
    });
    const told = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: onTrip.userId, kind: 'driver_blocked' },
    });
    expect(told.body).toBe(
      'Our team blocked your account until they review it. Open TON X to see why or to ask for a review.',
    );
    const b = await ctx.prisma.booking.findUniqueOrThrow({
      where: { number: Number(tripId.slice(3)) },
    });
    expect(b.status).toBe('accepted');
    // Still online, so the customer keeps seeing the truck until the trip ends.
    const p = await ctx.prisma.driverPresence.findUniqueOrThrow({
      where: { driverId: onTrip.userId },
    });
    expect(p.online).toBe(true);
    // The sweep leaves them online while the trip runs, and takes them offline after it.
    const dispatch = ctx.app.get(DispatchService);
    await dispatch.sweep();
    const during = await ctx.prisma.driverPresence.findUniqueOrThrow({
      where: { driverId: onTrip.userId },
    });
    expect(during.online).toBe(true);
    // The trip ends (the customer cancels it here, which ends it as well as a delivery).
    await ctx.prisma.booking.update({
      where: { id: b.id },
      data: { status: 'cancelled_by_customer', cancelledAt: new Date() },
    });
    await dispatch.sweep();
    const after = await ctx.prisma.driverPresence.findUniqueOrThrow({
      where: { driverId: onTrip.userId },
    });
    expect(after.online).toBe(false);
    const record = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'driver.blocked', driverId: onTrip.userId },
    });
    expect(record.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Trip under way', after: `${tripId} finishes` }),
      ]),
    );
  });

  it('unblocking lifts the block; the driver comes back offline and may go online', async () => {
    const res = await support.delete(`/admin/drivers/${free.userId}/block`).expect(200);
    expect(res.body.block).toBeUndefined();
    expect(['online', 'offline']).toContain(res.body.status);
    const block = await ctx.prisma.accountBlock.findFirstOrThrow({
      where: { userId: free.userId },
    });
    expect(block.liftedAt).not.toBeNull();
    // Again is harmless, and tells the driver once.
    await support.delete(`/admin/drivers/${free.userId}/block`).expect(200);
    const told = await ctx.prisma.notification.findMany({
      where: { userId: free.userId, kind: 'driver_unblocked' },
    });
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      topic: 'essential',
      title: 'You can take loads again',
      body: 'Our team lifted the block on your account. Go online to get loads.',
      link: { pathname: '/' },
    });

    await free.as.post('/drivers/me/offline').expect(200);
    await online(free, near(2));

    const records = await ctx.prisma.auditEvent.findMany({
      where: { driverId: free.userId, action: { startsWith: 'driver.' } },
      orderBy: { seq: 'asc' },
    });
    expect(records.map((r) => r.action)).toEqual(['driver.blocked', 'driver.unblocked']);
    expect(records[1]).toMatchObject({
      reason: 'Block was: Two customers reported rude language.',
      resourceName: free.name,
    });
  });
});
