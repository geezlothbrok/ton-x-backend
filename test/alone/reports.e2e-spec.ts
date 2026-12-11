import { randomBytes, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { report } from '../../src/reports/reports.views.js';
import { createTestApp } from '../setup/app.js';
import { caller, createStaff, phoneSignIn, staffSignIn } from '../setup/clients.js';

type Report = z.infer<typeof report>;

let ipCount = 0;
const nextIp = () => `10.43.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const MIN = 60_000;
const DAY = 86_400_000;

/**
 * Reports (AReports, D-037), from bookings this file makes. Runs alone (test/alone), so no
 * other file adds bookings between the two counts.
 */
describe('admin reports (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let finance: Awaited<ReturnType<typeof staffSignIn>>;
  let customerId: string;
  let typeId: string;
  /** The driver and truck on the delivered trips. */
  let driverId: string;
  let vehicleId: string;
  const tag = randomBytes(3).toString('hex');
  // Starts with "=": the CSV must not let a spreadsheet run it.
  const FROM = `=Zq Pickup ${tag}`;
  const TO = `Zq Dropoff ${tag}`;

  beforeAll(async () => {
    ctx = await createTestApp();
    finance = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['reports.view'], role: 'finance' }),
    );
    customerId = (await phoneSignIn(ctx, nextIp(), 'customer')).userId;
    const name = `Test reports ${tag}`;
    typeId = (
      await ctx.prisma.truckType.create({
        data: {
          name,
          nameKey: name.toLowerCase(),
          category: 'container',
          canCarry: 'One 20 ft container',
          goodFor: 'Tests',
          hidden: false,
        },
      })
    ).id;
    driverId = (await phoneSignIn(ctx, nextIp(), 'driver')).userId;
    const plate = `GT${randomBytes(3).toString('hex').toUpperCase()}`;
    vehicleId = (
      await ctx.prisma.vehicle.create({
        data: {
          truckTypeId: typeId,
          plate,
          activePlate: plate,
          year: 2018,
          colour: 'White',
          maxLoadKg: 20_000,
          owner: 'driver',
          cargoTypes: ['general'],
          capabilitiesVerifiedAt: new Date(),
        },
      })
    ).id;
    await ctx.prisma.driverProfile.update({
      where: { userId: driverId },
      data: {
        fullName: 'Report Driver',
        approval: 'approved',
        submittedAt: new Date(),
        approvedAt: new Date(),
        vehicleId,
      },
    });
  });
  afterAll(async () => {
    // A shown type without a price makes the pricing page refuse to save, which broke the
    // pricing file whenever it ran after this one: hide it again.
    await ctx.prisma.truckType.update({ where: { id: typeId }, data: { hidden: true } });
    await ctx.app.close();
  });

  /** Bookings straight into the table, with the times and money a report reads. */
  async function make(
    list: {
      at: Date;
      status: 'completed' | 'cancelled_by_customer' | 'requested';
      totalP?: number;
      waitMin?: number;
      later?: boolean;
      reason?: string | null;
    }[],
  ) {
    const rows = list.map((b) => ({
      id: randomUUID(),
      customerId,
      truckTypeId: typeId,
      status: b.status,
      pickupAt: b.later ? new Date(b.at.getTime() + 60 * MIN) : null,
      goodsKind: 'container' as const,
      weight: 'over_5t' as const,
      helpers: 0,
      distanceM: 12_000,
      durationS: 1_800,
      estimate: false,
      baseFareP: b.totalP ?? 10_000,
      distanceFareP: 0,
      helpersFareP: 0,
      subtotalP: b.totalP ?? 10_000,
      totalP: b.totalP ?? 10_000,
      feeBasisPoints: 1500,
      idempotencyKey: `k_${randomBytes(9).toString('base64url')}`,
      requestHash: 'test',
      createdAt: b.at,
      arrivedPickupAt: b.waitMin === undefined ? null : new Date(b.at.getTime() + b.waitMin * MIN),
      completedAt: b.status === 'completed' ? new Date(b.at.getTime() + 90 * MIN) : null,
      cancelledAt: b.status === 'cancelled_by_customer' ? b.at : null,
      cancelReason: b.reason ?? null,
      ...(b.status === 'completed' && {
        driverId,
        vehicleId,
        acceptedAt: new Date(b.at.getTime() + MIN),
        pinEnc: Buffer.from('test'),
        loadedAt: new Date(b.at.getTime() + 40 * MIN),
        arrivedDropoffAt: new Date(b.at.getTime() + 80 * MIN),
        deliveredAt: new Date(b.at.getTime() + 85 * MIN),
        receivedBy: 'Receiver',
        signature: 'signed',
      }),
    }));
    await ctx.prisma.booking.createMany({ data: rows });
    await ctx.prisma.bookingStop.createMany({
      data: rows.flatMap((r) => [
        {
          bookingId: r.id,
          seq: 0,
          kind: 'pickup' as const,
          title: 'Pickup road',
          subtitle: '',
          area: FROM,
          lat: 5.55,
          lng: -0.22,
        },
        {
          bookingId: r.id,
          seq: 1,
          kind: 'dropoff' as const,
          title: 'Dropoff road',
          subtitle: '',
          area: TO,
          lat: 5.66,
          lng: -0.01,
        },
      ]),
    });
  }

  const get = async (period: string) =>
    (await finance.get('/admin/reports').query({ period }).expect(200)).body as Report;
  const containers = (r: Report) => r.byCategory.find((c) => c.category === 'container')!.bookings;
  const reason = (r: Report, label: string) =>
    r.cancelReasons.find((c) => c.reason === label)?.count ?? 0;

  it('needs reports.view; answers the four truck groups for the period', async () => {
    await caller(ctx.http, nextIp()).get('/admin/reports').expect(401);
    const nobody = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['rules.view'] }),
    );
    await nobody.get('/admin/reports').expect(403, { code: 'NOT_ALLOWED' });
    await nobody.get('/admin/reports.csv').expect(403, { code: 'NOT_ALLOWED' });
    await finance.get('/admin/reports').query({ period: 'year' }).expect(400);

    const r = await get('today');
    expect(r.period).toBe('today');
    expect(r.byCategory.map((c) => [c.category, c.label])).toEqual([
      ['light', 'Light trucks'],
      ['cargo', 'Cargo trucks'],
      ['towing', 'Towing'],
      ['container', 'Containers'],
    ]);
    expect(r.from).toBe(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    const week = await get('week');
    expect(Date.parse(r.from) - Date.parse(week.from)).toBe(6 * DAY);
    expect(Date.parse(r.from) - Date.parse((await get('month')).from)).toBe(29 * DAY);
  });

  it('counts known bookings, cancel reasons and the route figures', async () => {
    const before = { today: await get('today'), week: await get('week') };
    // So "now minus a few minutes" is always today, start from midnight when it is early.
    const midnight = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime();
    const at = (minAgo: number) => new Date(Math.max(midnight + MIN, Date.now() - minAgo * MIN));
    // 30 delivered trips for now on one route today: GH₵ 400 and 500, waits 10 and 20 min.
    const trips = Array.from({ length: 30 }, (_, i) => ({
      at: at(5),
      status: 'completed' as const,
      totalP: i % 2 ? 50_000 : 40_000,
      waitMin: i % 2 ? 20 : 10,
    }));
    await make([
      ...trips,
      // A later booking on the route: in the fares, not in the pickup wait.
      { at: at(5), status: 'completed', totalP: 45_000, waitMin: 300, later: true },
      // Cancelled by the customer today, and one still looking for a driver.
      { at: at(4), status: 'cancelled_by_customer', reason: 'driver_late' },
      { at: at(4), status: 'cancelled_by_customer', reason: null },
      { at: at(3), status: 'requested' },
      // Three days ago: in the week, not today.
      { at: new Date(Date.now() - 3 * DAY), status: 'completed', totalP: 45_000, waitMin: 15 },
    ]);

    const today = await get('today');
    expect(containers(today) - containers(before.today)).toBe(34);
    expect(reason(today, 'Waited too long') - reason(before.today, 'Waited too long')).toBe(1);
    expect(reason(today, 'No reason given') - reason(before.today, 'No reason given')).toBe(1);
    expect(today.routes.find((x) => x.route === `${FROM} to ${TO}`)).toEqual({
      route: `${FROM} to ${TO}`,
      trips: 31,
      averageFare: 450, // (15 × 400 + 15 × 500 + 450) / 31
      averageWaitMin: 15,
    });

    const week = await get('week');
    expect(containers(week) - containers(before.week)).toBe(35);
    expect(week.routes.find((x) => x.route === `${FROM} to ${TO}`)?.trips).toBe(32);
  });

  it('downloads the same figures as formula-safe CSV, recorded in the audit log', async () => {
    const res = await finance.get('/admin/reports.csv').query({ period: 'today' }).expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const lines = res.text.split('\r\n');
    expect(lines[0]).toBe('Section,Name,Count,Average fare (GH₵),Average wait (min)');
    expect(lines).toContain(`Busiest routes,"'${FROM} to ${TO}",31,450,15`);
    expect(lines.some((l) => l.startsWith('Bookings by truck category,Containers,'))).toBe(true);
    expect(lines.some((l) => l.startsWith('Why customers cancelled,Waited too long,'))).toBe(true);

    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'report.downloaded' },
      orderBy: { seq: 'desc' },
    });
    expect(audit).toMatchObject({
      resourceType: 'report',
      resourceId: 'today',
      resourceName: 'today',
      category: 'administration',
      outcome: 'success',
    });
  });
});
