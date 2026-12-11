import { randomBytes } from 'node:crypto';
import type { z } from 'zod';
import { dueOnFor, mondayOf, ymd } from '../../src/money/ledger.rules.js';
import type { settingsView } from '../../src/settings/settings.views.js';
import { createTestApp } from '../setup/app.js';
import {
  caller,
  createStaff,
  phoneSignIn,
  staffSignIn,
  type SignedInUser,
} from '../setup/clients.js';
import { uniquePhone } from '../setup/prisma.js';
import { uniquePlate } from '../setup/drivers.js';

type Settings = z.infer<typeof settingsView>;
type Staff = Awaited<ReturnType<typeof staffSignIn>>;

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
/** About 1 km of latitude. */
const KM = 0.009;
const place = (title: string, coord: { latitude: number; longitude: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});

let ipCount = 0;
const nextIp = () => `10.41.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;

/**
 * Admin Settings (ASettings, D-037). Runs alone (test/alone): it changes values every other
 * test file depends on, and puts the starting values back at the end.
 */
describe('admin settings (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let owner: Staff;
  let viewer: Staff;
  let start: Settings;

  beforeAll(async () => {
    ctx = await createTestApp();
    owner = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        permissions: ['settings.view', 'settings.change', 'customers.view', 'customers.change'],
        role: 'owner',
        name: 'Akosua Boateng',
      }),
    );
    viewer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['settings.view'] }),
    );
    start = (await owner.get('/admin/settings').expect(200)).body as Settings;
  });
  afterAll(async () => {
    // Put the starting values back for the next run's other files.
    const now = (await owner.get('/admin/settings').expect(200)).body as Settings;
    await owner
      .put('/admin/settings')
      .send({ ...bodyOf(start), basedOn: now.updatedAt })
      .expect(200);
    await ctx.app.close();
  });

  const bodyOf = (s: Settings) => {
    const { updatedAt, updatedBy: _by, ...rest } = s;
    return { ...rest, basedOn: updatedAt };
  };
  const current = async () => (await owner.get('/admin/settings').expect(200)).body as Settings;
  /** Saves from the values now; answers the body after checking the status. */
  const save = async (patch: Partial<Settings>, status = 200, as: Staff = owner) =>
    (
      await as
        .put('/admin/settings')
        .send({ ...bodyOf(await current()), ...patch })
        .expect(status)
    ).body as Record<string, unknown>;

  it('starts with the values the server used before; needs settings.view to look', async () => {
    expect(start).toMatchObject({
      firstSearchKm: 10,
      acceptSeconds: 20,
      widestSearchKm: 25,
      feesDueDay: 1,
      maxDiscount: 500,
      supportPhone: null,
    });
    expect(start.regions).toHaveLength(16);
    expect(start.regions[0]).toEqual({ id: 'greater-accra', name: 'Greater Accra', on: true });
    expect(start.regions.every((r) => r.on)).toBe(true);

    await caller(ctx.http, nextIp()).get('/admin/settings').expect(401);
    const nobody = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['customers.view'] }),
    );
    await nobody.get('/admin/settings').expect(403, { code: 'NOT_ALLOWED' });
  });

  it('refuses saving without settings.change, and records the refusal', async () => {
    expect(await save({ maxDiscount: 400 }, 403, viewer)).toEqual({ code: 'NOT_ALLOWED' });
    const denied = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'access.denied', resourceId: 'PUT /api/v1/admin/settings' },
      orderBy: { seq: 'desc' },
    });
    expect(denied.reason).toBe('Needs settings.change');
    expect((await current()).maxDiscount).toBe(500);
  });

  it('checks every range and the phone, saving nothing when one is wrong', async () => {
    const field = async (patch: Partial<Settings>) => (await save(patch, 422)).field;
    expect(await field({ firstSearchKm: 0 })).toBe('firstSearchKm');
    expect(await field({ acceptSeconds: 61 })).toBe('acceptSeconds');
    expect(await field({ widestSearchKm: 101 })).toBe('widestSearchKm');
    expect(await field({ firstSearchKm: 20, widestSearchKm: 15 })).toBe('widestSearchKm');
    expect(await field({ maxDiscount: 501 })).toBe('maxDiscount');
    expect(await field({ maxDiscount: 9 })).toBe('maxDiscount');
    expect(await field({ maxDiscount: 20.5 })).toBe('maxDiscount');
    expect(await field({ feesDueDay: 7 })).toBe('feesDueDay');
    expect(await field({ supportPhone: '024 123 4567' })).toBe('supportPhone');
    const s = await current();
    expect(await field({ regions: s.regions.slice(1) })).toBe('regions');
    expect(await save({ regions: s.regions.map((r) => ({ ...r, on: false })) }, 422)).toEqual({
      code: 'NO_REGION',
    });
    // A body of the wrong shape is refused before the checks.
    await owner
      .put('/admin/settings')
      .send({ ...bodyOf(s), maxDiscount: 'lots' })
      .expect(400);
    expect(await current()).toEqual(s);
  });

  it('saves, records before and after, and refuses a page that started earlier', async () => {
    const before = await current();
    const regions = before.regions.map((r) => (r.id === 'northern' ? { ...r, on: false } : r));
    const saved = (await save({
      regions,
      supportPhone: '+233241234567',
      maxDiscount: 300,
    })) as unknown as Settings;
    expect(saved).toMatchObject({
      maxDiscount: 300,
      supportPhone: '+233241234567',
      updatedBy: 'Akosua Boateng',
    });
    expect(saved.regions.find((r) => r.id === 'northern')?.on).toBe(false);
    expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));

    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'settings.changed' },
      orderBy: { seq: 'desc' },
    });
    expect(audit).toMatchObject({ resourceType: 'settings', category: 'administration' });
    expect(audit.changes).toEqual([
      { field: 'regions.northern', label: 'Northern region', before: 'On', after: 'Off' },
      {
        field: 'maxDiscount',
        label: 'Most discount on one trip',
        before: 'GH₵ 500',
        after: 'GH₵ 300',
      },
      { field: 'supportPhone', label: 'Support phone', before: 'Not set', after: '+233241234567' },
    ]);

    // The page that loaded `before` saves nothing and is told who saved.
    await owner
      .put('/admin/settings')
      .send({ ...bodyOf(before), maxDiscount: 450 })
      .expect(409, { code: 'CHANGED_SINCE', by: 'Akosua Boateng' });

    // Saving the same values again changes and records nothing.
    const count = await ctx.prisma.auditEvent.count({ where: { action: 'settings.changed' } });
    const same = (await save({})) as unknown as Settings;
    expect(same.updatedAt).toBe(saved.updatedAt);
    expect(await ctx.prisma.auditEvent.count({ where: { action: 'settings.changed' } })).toBe(
      count,
    );
  });

  it('the most discount on one trip limits new discounts at once', async () => {
    const c = await ctx.prisma.user.create({
      data: { phone: uniquePhone(), customer: { create: { fullName: 'Efua Sarpong' } } },
    });
    const give = (amount: number) =>
      owner.post(`/admin/customers/${c.id}/discounts`).send({ amount, label: 'Sorry' });

    await save({ maxDiscount: 40 });
    expect((await owner.get(`/admin/customers/${c.id}`).expect(200)).body.maxDiscount).toBe(40);
    await give(30).expect(200);
    expect((await give(11).expect(422)).body).toEqual({ code: 'TOO_MUCH', most: 10 });
    await give(10).expect(200);

    // Lowering it keeps discounts already given; it only limits new ones (D-033).
    await save({ maxDiscount: 20 });
    const page = (await owner.get(`/admin/customers/${c.id}`).expect(200)).body as {
      maxDiscount: number;
      discounts: { amount: number }[];
    };
    expect(page.maxDiscount).toBe(20);
    expect(page.discounts.map((d) => d.amount).sort()).toEqual([10, 30]);
    expect((await give(1).expect(422)).body).toEqual({ code: 'TOO_MUCH', most: 0 });

    await save({ maxDiscount: 500 });
    await give(100).expect(200);
  });

  it('a region turned off takes no quotes or bookings from customers there', async () => {
    const who = await phoneSignIn(ctx, nextIp(), 'customer');
    const quote = () => who.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 });
    const before = (await quote().expect(200)).body as { quoteId: string };
    const s = await current();
    await save({ regions: s.regions.map((r) => ({ ...r, on: r.id !== 'greater-accra' })) });
    expect((await quote().expect(422)).body).toEqual({
      code: 'REGION_CLOSED',
      region: 'Greater Accra',
    });
    // A quote from before is refused at booking too.
    const typeId = (await ctx.prisma.truckType.findFirstOrThrow({ where: { hidden: false } })).id;
    const refused = await who.as
      .post('/bookings')
      .set('Idempotency-Key', `k_${randomBytes(9).toString('base64url')}`)
      .send({
        quoteId: before.quoteId,
        truckTypeId: typeId,
        pickup: place('Abossey Okai', ABOSSEY),
        dropoff: place('Community 1', COMMUNITY_1),
        stops: [],
        goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
        when: { mode: 'now' },
        quotedTotal: 1,
      })
      .expect(422);
    expect(refused.body).toMatchObject({ code: 'REGION_CLOSED' });
    await save({ regions: s.regions.map((r) => ({ ...r, on: true })) });
    await quote().expect(200);
  });

  it('dispatch uses the search distances and seconds to accept', async () => {
    const name = `Test settings dispatch ${randomBytes(3).toString('hex')}`;
    const type = await ctx.prisma.truckType.create({
      data: {
        name,
        nameKey: name.toLowerCase(),
        category: 'light',
        canCarry: 'Up to 1.5 tonnes',
        goodFor: 'Tests',
        hidden: false,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    const d = await approvedDriver(type.id);
    // 28 km north of the pickup: past the starting widest search of 25 km.
    const far = { latitude: ABOSSEY.latitude + 28 * KM, longitude: ABOSSEY.longitude };
    await d.as
      .post('/drivers/me/online')
      .send({
        position: {
          ...far,
          accuracy: 10,
          heading: 90,
          speed: 0,
          at: new Date(Date.now() - 2000).toISOString(),
        },
      })
      .expect(200);

    await save({ firstSearchKm: 2, widestSearchKm: 30, acceptSeconds: 45 });
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    await book(customer, type.id);
    const offer = await ctx.prisma.bookingOffer.findFirstOrThrow({
      where: { driverId: d.userId },
    });
    expect(offer.expiresAt.getTime() - offer.sentAt.getTime()).toBe(45_000);
    await d.as.post('/drivers/me/offline').expect(200);
    await save({ firstSearchKm: 10, widestSearchKm: 25, acceptSeconds: 20 });
  });

  it('driver fees are due on the weekday in Settings', async () => {
    const name = `Test settings fees ${randomBytes(3).toString('hex')}`;
    const type = await ctx.prisma.truckType.create({
      data: {
        name,
        nameKey: name.toLowerCase(),
        category: 'light',
        canCarry: 'Up to 1.5 tonnes',
        goodFor: 'Tests',
        hidden: false,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    const d = await approvedDriver(type.id);
    const monday = mondayOf(new Date());
    const dueOn = async () =>
      ((await d.as.get('/drivers/me/fees').expect(200)).body as { dueOn: string }).dueOn;
    expect(await dueOn()).toBe(ymd(dueOnFor(monday, 1)));
    await save({ feesDueDay: 5 });
    expect(await dueOn()).toBe(ymd(dueOnFor(monday, 5)));
    expect(ymd(dueOnFor(monday, 5))).toBe(ymd(new Date(monday.getTime() + 11 * 86_400_000)));
    await save({ feesDueDay: 1 });
  });

  async function approvedDriver(typeId: string): Promise<SignedInUser> {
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
        fullName: 'Settings Driver',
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
    await who.as
      .post('/bookings')
      .set('Idempotency-Key', `k_${randomBytes(9).toString('base64url')}`)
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
  }
});
