import { randomBytes } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';

let ipCount = 0;
const nextIp = () => `10.42.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const MIN = 60_000;
const DAY = 86_400_000;
const tag = () => randomBytes(4).toString('hex');

/** The driver's score (DScore) from known trips, ratings and offers. */
describe('driver score (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let typeId: string;
  let customer: SignedInUser;
  let viewer: Awaited<ReturnType<typeof staffSignIn>>;

  beforeAll(async () => {
    ctx = await createTestApp();
    const name = `Test score ${tag()}`;
    typeId = (
      await ctx.prisma.truckType.create({
        data: {
          name,
          nameKey: name.toLowerCase(),
          category: 'light',
          canCarry: 'Up to 1.5 tonnes',
          goodFor: 'Tests',
          hidden: false,
          price: { create: { baseP: 10_000, perKmP: 1_000 } },
        },
      })
    ).id;
    customer = await phoneSignIn(ctx, nextIp(), 'customer');
    viewer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['drivers.view'] }),
    );
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function driver() {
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
    const fullName = `Kojo Score ${tag()}`;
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
    return { ...d, fullName, vehicleId: v.id };
  }
  type Driver = Awaited<ReturnType<typeof driver>>;

  /** A completed trip; `pickupAt` makes it a trip booked for a time. */
  async function trip(d: Driver, o: { pickupAt?: Date; arrivedPickupAt?: Date } = {}) {
    const at = new Date(Date.now() - 2 * MIN);
    return ctx.prisma.booking.create({
      data: {
        customerId: customer.userId,
        truckTypeId: typeId,
        status: 'completed',
        pickupAt: o.pickupAt ?? null,
        goodsKind: 'spare_parts',
        weight: 'under_1t',
        helpers: 0,
        distanceM: 10_000,
        durationS: 1200,
        estimate: true,
        baseFareP: 10_000,
        distanceFareP: 10_000,
        helpersFareP: 0,
        subtotalP: 20_000,
        totalP: 20_000,
        feeBasisPoints: 1500,
        idempotencyKey: `k_${tag()}${tag()}`,
        requestHash: 'test',
        driverId: d.userId,
        vehicleId: d.vehicleId,
        acceptedAt: at,
        pinEnc: Buffer.from('test'),
        arrivedPickupAt: o.arrivedPickupAt ?? at,
        loadedAt: at,
        arrivedDropoffAt: at,
        deliveredAt: at,
        receivedBy: 'Receiver',
        signature: 'M1 1 L2 2',
        completedAt: at,
      },
    });
  }

  const rate = (
    d: Driver,
    bookingId: string,
    stars: number,
    tags: string[],
    review: 'none' | 'published' | 'held' | 'hidden' = 'none',
  ) =>
    ctx.prisma.rating.create({
      data: {
        bookingId,
        direction: 'customer_to_driver',
        reviewerId: customer.userId,
        revieweeId: d.userId,
        stars,
        tags,
        ...(review !== 'none' && { comment: 'A written review', review }),
      },
    });

  async function offers(d: Driver, statuses: string[], sentAt = new Date()) {
    const b = await trip(d);
    for (const status of statuses) {
      await ctx.prisma.bookingOffer.create({
        data: {
          bookingId: b.id,
          driverId: d.userId,
          vehicleId: d.vehicleId,
          round: new Date(),
          status: status as 'accepted',
          distanceM: 2_000,
          sentAt,
          expiresAt: new Date(sentAt.getTime() + 20_000),
          answeredAt: new Date(sentAt.getTime() + 5_000),
        },
      });
    }
    return b;
  }

  const score = async (d: SignedInUser) =>
    (await d.as.get('/drivers/me/score').expect(200)).body as Record<string, unknown>;

  it('a new driver has nothing to count: dashes, no made-up figures', async () => {
    const d = await driver();
    expect(await score(d)).toEqual({
      rating: null,
      ratedTrips: 0,
      acceptedPct: null,
      completedPct: null,
      onTimePct: null,
      liked: [],
      priorityAbove: null,
    });
  });

  it('works out every figure from trips, ratings and offers', async () => {
    const d = await driver();
    const soon = new Date(Date.now() - 60 * MIN);
    // Booked for a time: on time (5 minutes early), then late (10 minutes after).
    const early = await trip(d, {
      pickupAt: soon,
      arrivedPickupAt: new Date(soon.getTime() - 5 * MIN),
    });
    const late = await trip(d, {
      pickupAt: soon,
      arrivedPickupAt: new Date(soon.getTime() + 10 * MIN),
    });
    // For now: no promised time, so not counted for "on time".
    const hidden = await trip(d);
    await trip(d);
    await rate(d, early.id, 5, ['Careful with goods', 'Polite']);
    await rate(d, late.id, 4, ['Careful with goods', 'Call me 0244 000 000'], 'published');
    // A review a moderator hid leaves the score (D-060).
    await rate(d, hidden.id, 1, ['Polite', 'On time'], 'hidden');
    // One cancel by the driver.
    await ctx.prisma.bookingEvent.create({
      data: {
        bookingId: hidden.id,
        kind: 'driver_cancelled',
        actorType: 'driver',
        actorId: d.userId,
      },
    });
    // Offers: 3 accepted, 1 declined, 1 expired in the last 30 days (withdrawn ones and
    // older ones do not count). Each `offers` call adds one completed trip too.
    await offers(d, ['accepted', 'accepted', 'accepted', 'declined', 'expired', 'withdrawn']);
    await offers(d, ['declined', 'declined'], new Date(Date.now() - 31 * DAY));

    // 6 completed, 1 cancelled by the driver: 86%.
    const s = await score(d);
    expect(s).toEqual({
      rating: 4.5,
      ratedTrips: 2,
      acceptedPct: 60,
      completedPct: 86,
      onTimePct: 50,
      liked: [
        { label: 'Careful with goods', count: 2 },
        { label: 'Polite', count: 1 },
      ],
      priorityAbove: null,
    });

    // The same numbers on Earnings and the admin driver page.
    const e = (await d.as.get('/drivers/me/earnings').expect(200)).body;
    expect(e.score).toEqual({ rating: 4.5, completedPct: 86 });
    const admin = (await viewer.get(`/admin/drivers/${d.userId}`).expect(200)).body;
    expect(admin).toMatchObject({ score: 4.5, completedPct: 86, trips: 6 });
    const list = (await viewer.get('/admin/drivers').query({ q: d.fullName }).expect(200)).body;
    expect(list.rows).toEqual([expect.objectContaining({ id: d.userId, score: 4.5, trips: 6 })]);
  });

  it('only a driver opens the score', async () => {
    await customer.as.get('/drivers/me/score').expect(401);
  });
});
