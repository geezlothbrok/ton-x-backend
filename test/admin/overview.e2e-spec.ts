import { randomBytes } from 'node:crypto';
import type { z } from 'zod';
import type { overview } from '../../src/admin-overview/overview.views.js';
import { createTestApp } from '../setup/app.js';
import { caller, createStaff, phoneSignIn, staffSignIn } from '../setup/clients.js';
import { registeredDriver } from '../setup/drivers.js';

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const TEMA = { latitude: 5.6698, longitude: -0.0166 };
const place = (title: string, coord: { latitude: number; longitude: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});

type Overview = z.infer<typeof overview>;

let ipCount = 0;
const nextIp = () => `10.32.0.${++ipCount}`;

/** Admin overview "Today" (D-028): open to every signed-in staff member. */
describe('admin overview (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let staff: Awaited<ReturnType<typeof staffSignIn>>;

  beforeAll(async () => {
    ctx = await createTestApp();
    // No permissions at all: the overview is for everyone; the page hides rows by permission.
    staff = await staffSignIn(ctx, nextIp(), await createStaff(ctx, { permissions: [] }));
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('needs a signed-in staff member', async () => {
    await caller(ctx.http, nextIp()).get('/admin/overview/today').expect(401);
  });

  it("answers today's numbers in the dashboard's shape", async () => {
    const res = await staff.get('/admin/overview/today').expect(200);
    const o = res.body as Overview;
    expect(o.date).toBe(new Date().toISOString().slice(0, 10));
    expect(o.pickupWait.targetMin).toBe(15);
    // Money changes made by other test files may be waiting (counted in money-changes).
    expect(o.needs.moneyToApprove).toBeGreaterThanOrEqual(0);
    expect(o.byHour[0].hour).toBe(6);
    expect(o.byHour.at(-1)?.hour).toBeGreaterThanOrEqual(17);
    expect(o.bookings.delivered).toBeLessThanOrEqual(o.bookings.total);
    expect(o.trucks.onTrip).toBeGreaterThanOrEqual(0);
    expect(o.cash.feePct).toBeGreaterThan(0);
    expect(Array.isArray(o.running)).toBe(true);
  });

  it('counts a new booking with no driver and a driver waiting for approval', async () => {
    const before = (await staff.get('/admin/overview/today').expect(200)).body as Overview;
    await registeredDriver(ctx, nextIp());
    const name = `Test overview ${randomBytes(3).toString('hex')}`;
    const type = await ctx.prisma.truckType.create({
      data: {
        name,
        nameKey: name.toLowerCase(),
        category: 'light',
        canCarry: 'Up to 1 tonne',
        goodFor: 'Tests',
        hidden: false,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    // One approved driver drives it but is offline, so the booking is taken and waits.
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    const plate = `GT${randomBytes(3).toString('hex').toUpperCase()}`;
    const v = await ctx.prisma.vehicle.create({
      data: {
        truckTypeId: type.id,
        plate,
        activePlate: plate,
        year: 2018,
        colour: 'White',
        maxLoadKg: 1500,
        owner: 'driver',
        cargoTypes: ['general'],
        capabilitiesVerifiedAt: new Date(),
      },
    });
    await ctx.prisma.driverProfile.update({
      where: { userId: d.userId },
      data: {
        fullName: 'Offline Driver',
        approval: 'approved',
        submittedAt: new Date(),
        approvedAt: new Date(),
        vehicleId: v.id,
        journeys: { create: { maxHours: 8, journeyTypes: ['local'], regions: [], routes: '' } },
      },
    });
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const q = (
      await customer.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: TEMA }).expect(200)
    ).body as { quoteId: string; prices: Record<string, { total: number }> };
    await customer.as
      .post('/bookings')
      .set('Idempotency-Key', `k_${randomBytes(9).toString('base64url')}`)
      .send({
        quoteId: q.quoteId,
        truckTypeId: type.id,
        pickup: place('Abossey Okai', ABOSSEY),
        dropoff: place('Tema', TEMA),
        stops: [],
        goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
        when: { mode: 'now' },
        quotedTotal: q.prices[type.id].total,
      })
      .expect(201);

    const after = (await staff.get('/admin/overview/today').expect(200)).body as Overview;
    expect(after.bookings.total).toBeGreaterThan(before.bookings.total);
    expect(after.needs.noDriver).toBeGreaterThan(0);
    expect(after.needs.toApprove).toBeGreaterThan(0);
    const hour = new Date().getUTCHours();
    if (hour >= 6) {
      expect(after.byHour.find((h) => h.hour === hour)?.bookings).toBeGreaterThan(0);
    }
  });
});
