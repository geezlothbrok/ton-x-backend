import { randomBytes } from 'node:crypto';
import type { BookingStatus } from '../../src/generated/prisma/client.js';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';

let ipCount = 0;
const nextIp = () => `10.9.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const tag = () => randomBytes(3).toString('hex');

/**
 * A driver with past trips deletes their account (D-055 item 11): finished trips stay for
 * the records and the customer's history as "Former driver" (staff still see the name,
 * D-081); a trip under way refuses it.
 */
describe('deleting a driver account with past trips (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let typeId: string;
  let customer: SignedInUser;
  let staff: Awaited<ReturnType<typeof staffSignIn>>;

  beforeAll(async () => {
    ctx = await createTestApp();
    const name = `Test deletion ${tag()}`;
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
    typeId = t.id;
    customer = await phoneSignIn(ctx, nextIp(), 'customer');
    staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        role: 'finance',
        name: 'Ama Finance',
        permissions: ['bookings.view', 'payments.view', 'fees.view', 'fees.change'],
      }),
    );
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /** An approved driver with a truck, signed in to the driver app. */
  async function driver(fullName = `Kofi Leaving ${tag()}`, phone?: string) {
    const d = await phoneSignIn(ctx, nextIp(), 'driver', phone);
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
    return { ...d, name: fullName, vehicleId: v.id, plate };
  }

  /** A trip saved straight to the database: GH₵ 450 fare, 15% fee (GH₵ 67.50 owed). */
  async function trip(d: Awaited<ReturnType<typeof driver>>, status: BookingStatus = 'completed') {
    const at = new Date(Date.now() - 60_000);
    const done = status === 'completed';
    const atDropoff = done || status === 'delivered';
    const b = await ctx.prisma.booking.create({
      data: {
        customerId: customer.userId,
        truckTypeId: typeId,
        status,
        goodsKind: 'spare_parts',
        weight: 'under_1t',
        helpers: 0,
        distanceM: 10_000,
        durationS: 1200,
        estimate: true,
        baseFareP: 10_000,
        distanceFareP: 35_000,
        helpersFareP: 0,
        subtotalP: 45_000,
        totalP: 45_000,
        feeBasisPoints: 1500,
        idempotencyKey: `k_${tag()}${tag()}`,
        requestHash: 'test',
        driverId: d.userId,
        vehicleId: d.vehicleId,
        acceptedAt: at,
        pinEnc: ctx.crypto.encrypt(Buffer.from('1234')),
        arrivedPickupAt: at,
        loadedAt: at,
        ...(atDropoff && {
          arrivedDropoffAt: at,
          deliveredAt: at,
          receivedBy: 'Receiver',
          signature: 'M1 1 L2 2',
        }),
        ...(done && { completedAt: at, customerPaidAt: at }),
        stops: {
          create: [
            {
              seq: 0,
              kind: 'pickup',
              title: 'Abossey Okai',
              subtitle: 'Accra',
              area: 'Abossey Okai',
              lat: 5.5568,
              lng: -0.2253,
            },
            {
              seq: 1,
              kind: 'dropoff',
              title: 'Community 1',
              subtitle: 'Tema',
              area: 'Tema',
              lat: 5.6698,
              lng: -0.0166,
            },
          ],
        },
      },
    });
    return { id: b.id, tripId: `TX-${b.number}` };
  }

  /** The driver pays this week's fees and staff mark them received. */
  async function settleFees(d: SignedInUser) {
    const f = (await d.as.get('/drivers/me/fees').expect(200)).body as { reference: string };
    await staff.post(`/admin/fees/${f.reference}/received`).expect(200);
    return f.reference;
  }

  it('deletes a driver whose trips are finished; the trips stay as "Former driver"', async () => {
    const d = await driver();
    const done = await trip(d);
    const reference = await settleFees(d);

    await d.as.delete('/drivers/me').expect(200, { ok: true });
    await d.as.get('/drivers/me/profile').expect(401);

    // The booking keeps the person's users row (no phone, no profile) and its truck.
    const b = await ctx.prisma.booking.findUniqueOrThrow({
      where: { id: done.id },
      include: { driver: { include: { driver: true } } },
    });
    expect(b).toMatchObject({ status: 'completed', driverId: d.userId, vehicleId: d.vehicleId });
    expect(b.driver).toMatchObject({ phone: null });
    expect(b.driver!.deletedAt).not.toBeNull();
    expect(b.driver!.driver).toBeNull();
    expect(b.feeStatementId).not.toBeNull();

    // The customer still reads the trip, without the driver's name or number.
    const seen = await customer.as.get(`/trips/${done.tripId}`).expect(200);
    expect(seen.body).toMatchObject({
      id: done.tripId,
      status: 'paid',
      driver: {
        id: '',
        name: 'Former driver',
        firstName: 'Former driver',
        phone: '',
        checks: [],
        tripCount: 0,
        rating: 0,
      },
      vehicle: { plate: d.plate, colour: 'White', year: 2018, maxLoadKg: 1500 },
      price: { total: 450 },
    });
    expect(JSON.stringify(seen.body)).not.toContain(d.name);
    const summary = await customer.as.get(`/bookings/${done.tripId}`).expect(200);
    expect(summary.body).toMatchObject({ bookingId: done.tripId, total: 450 });
    expect(summary.body.driverName).toBeUndefined();
    const past = (await customer.as.get('/trips').query({ scope: 'past' }).expect(200)).body as {
      id: string;
      listStatus: string;
    }[];
    expect(past.find((t) => t.id === done.tripId)).toMatchObject({ listStatus: 'delivered' });

    // Staff still read the trip, its cash and its fee week, with the driver's name (D-081).
    const former = `${d.name} (former driver)`;
    expect(b.driver).toMatchObject({ formerDriverName: d.name });
    const admin = await staff.get(`/admin/bookings/${done.tripId}`).expect(200);
    expect(admin.body).toMatchObject({
      id: done.tripId,
      driver: { id: d.userId, name: former, phone: '', plate: d.plate },
      money: { cashToCollect: 450 },
    });
    const payments = await staff
      .get('/admin/payments')
      .query({ day: new Date().toISOString().slice(0, 10), q: done.tripId })
      .expect(200);
    expect(payments.body.rows).toEqual([
      expect.objectContaining({ tripId: done.tripId, driver: former, cash: 450 }),
    ]);
    const feeRows = await staff.get('/admin/fees').query({ q: reference }).expect(200);
    expect(feeRows.body.rows).toEqual([
      expect.objectContaining({ id: reference, driver: former, status: 'received' }),
    ]);

    const record = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'driver.account_deleted', driverId: d.userId },
    });
    expect(record).toMatchObject({ outcome: 'success' });
  });

  it('keeps a customer account on the same number, and the old trip shows no number', async () => {
    const both = await phoneSignIn(ctx, nextIp(), 'customer');
    const d = await driver(`Yaw Both ${tag()}`, both.phone);
    expect(d.userId).toBe(both.userId);
    const done = await trip(d);
    await settleFees(d);

    await d.as.delete('/drivers/me').expect(200);
    await both.as.get('/customers/me').expect(200);
    const admin = await staff.get(`/admin/bookings/${done.tripId}`).expect(200);
    expect(admin.body.driver).toMatchObject({ name: `${d.name} (former driver)`, phone: '' });
    expect(JSON.stringify(admin.body)).not.toContain(both.phone);
  });

  it('still refuses while a trip is under way (ON_TRIP), and keeps the account', async () => {
    const d = await driver();
    await trip(d);
    await settleFees(d);
    const open = await trip(d, 'in_transit');

    await d.as.delete('/drivers/me').expect(409, { code: 'ON_TRIP' });
    await d.as.get('/drivers/me/profile').expect(200);
    const b = await ctx.prisma.booking.findUniqueOrThrow({ where: { id: open.id } });
    expect(b).toMatchObject({ status: 'in_transit', driverId: d.userId });
  });

  it('still refuses while the cash on a delivered trip waits for the driver', async () => {
    const d = await driver();
    await trip(d, 'delivered');
    await d.as.delete('/drivers/me').expect(409, { code: 'ON_TRIP' });
  });

  it('still refuses while fees are owed (FEES_OWED)', async () => {
    const d = await driver();
    await trip(d);
    const res = await d.as.delete('/drivers/me').expect(409);
    expect(res.body).toMatchObject({ code: 'FEES_OWED', amount: 67.5 });
  });
});
