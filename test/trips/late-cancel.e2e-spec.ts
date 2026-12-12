import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { FeesLedger } from '../../src/money/fees-ledger.service.js';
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
const nextIp = () => `10.9.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
let opCount = 0;
const meta = (extra: object = {}) => ({
  opId: `lc-test-${Date.now().toString(36)}-${opCount++}`,
  at: new Date().toISOString(),
  ...extra,
});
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

/** D-096: the late cancel fee, from the cancel at the pickup to the driver's statement. */
describe('late cancel fee (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const full = `Test late ${randomBytes(3).toString('hex')}`;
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
    await d.as
      .post('/drivers/me/online')
      .send({ position: point(north(0.5), 5) })
      .expect(200);
    return d;
  }

  async function quote(who: SignedInUser, typeId: string) {
    const q = (
      await who.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 }).expect(200)
    ).body as { quoteId: string; prices: Record<string, { total: number }>; lateFee?: number };
    return { id: q.quoteId, total: q.prices[typeId].total, lateFee: q.lateFee };
  }

  const bookBody = (quoteId: string, typeId: string, quotedTotal: number) => ({
    quoteId,
    truckTypeId: typeId,
    pickup: place('Abossey Okai', ABOSSEY),
    dropoff: place('Community 1', COMMUNITY_1),
    stops: [],
    goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
    when: { mode: 'now' },
    quotedTotal,
  });

  async function book(who: SignedInUser, typeId: string) {
    const q = await quote(who, typeId);
    const res = await who.as
      .post('/bookings')
      .set('Idempotency-Key', key())
      .send(bookBody(q.id, typeId, q.total + (q.lateFee ?? 0)))
      .expect(201);
    return res.body.bookingId as string;
  }

  /** `d` takes the customer's new booking and drives to the pickup. */
  async function takeAndArrive(d: SignedInUser) {
    const offer = (await d.as.get('/drivers/me/offer').expect(200)).body as {
      id: string;
      cash: number;
      lateFee?: number;
    };
    await d.as.post(`/offers/${offer.id}/accept`).expect(200);
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(ABOSSEY)] })
      .expect(200);
    await d.as.post('/drivers/me/trip/arrive').send(meta()).expect(200);
    return offer;
  }

  async function lateCancel(customer: SignedInUser, id: string) {
    const asked = await customer.as.post(`/trips/${id}/cancel`).send({}).expect(409);
    expect(asked.body).toEqual({ code: 'LATE_FEE', fee: 40 });
    await customer.as
      .post(`/trips/${id}/cancel`)
      .send({ acceptFee: 30 })
      .expect(409, { code: 'LATE_FEE', fee: 40 });
    await customer.as
      .post(`/trips/${id}/cancel`)
      .send({ acceptFee: 40 })
      .expect(200, { ok: true, fee: 40 });
  }

  const statementOf = (driverId: string) =>
    ctx.prisma.driverFeeStatement.findFirst({
      where: { driverId },
      orderBy: { periodStart: 'desc' },
    });

  it('charges a cancel at the pickup to the next trip, and credits the driver who came', async () => {
    const type = await truckType();
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const first = await driver(type, 'Driver Came For Nothing');

    // Cancelling before the driver arrives is free.
    const free = await book(customer, type);
    const freeOffer = (await first.as.get('/drivers/me/offer').expect(200)).body as { id: string };
    await first.as.post(`/offers/${freeOffer.id}/accept`).expect(200);
    await customer.as.post(`/trips/${free}/cancel`).send({}).expect(200, { ok: true, fee: 0 });

    // At the pickup it costs the late cancel fee, once agreed to.
    await first.as
      .post('/drivers/me/location')
      .send({ points: [point(north(0.5))] })
      .expect(200);
    const id = await book(customer, type);
    await takeAndArrive(first);
    await lateCancel(customer, id);
    // Sent again (a retry): nothing more.
    await customer.as
      .post(`/trips/${id}/cancel`)
      .send({ acceptFee: 40 })
      .expect(200, { ok: true, fee: 0 });
    expect(await ctx.prisma.lateCancelFee.count({ where: { customerId: customer.userId } })).toBe(
      1,
    );

    const receipt = await customer.as.get(`/trips/${id}`).expect(200);
    expect(receipt.body).toMatchObject({ status: 'cancelled', cancelled: { fee: 40 } });
    const past = (await customer.as.get('/trips?scope=past').expect(200)).body as {
      id: string;
      total: number;
    }[];
    expect(past.find((t) => t.id === id)?.total).toBe(40);
    expect(past.find((t) => t.id === free)?.total).toBe(0);
    const driverPast = (await first.as.get('/drivers/me/trips').expect(200)).body as {
      id: string;
      lateCancelCredit?: number;
    }[];
    expect(driverPast.find((t) => t.id === id)?.lateCancelCredit).toBe(40);

    // The next quote shows it, and a booking that leaves it out is told the new total.
    const q = await quote(customer, type);
    expect(q.lateFee).toBe(40);
    const stale = await customer.as
      .post('/bookings')
      .set('Idempotency-Key', key())
      .send(bookBody(q.id, type, q.total))
      .expect(409);
    expect(stale.body).toEqual({ code: 'PRICE_CHANGED', total: q.total + 40 });

    // Another driver takes the next trip; the first goes offline.
    await first.as.post('/drivers/me/offline').expect(200);
    const second = await driver(type, 'Driver Collects It');
    const next = await book(customer, type);
    const offer = await takeAndArrive(second);
    expect(offer.lateFee).toBe(40);
    expect(offer.cash).toBe(q.total + 40);
    const before = await customer.as.get(`/trips/${next}`).expect(200);
    expect(before.body.price).toMatchObject({ total: q.total + 40, lateFee: 40 });

    // Starting the trip takes the fee onto it.
    const pin = before.body.pin as string;
    const photos = [photo('loading_on_truck').info, photo('loading_tied_down').info];
    const started = await second.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin, photos }))
      .expect(200);
    expect(started.body.price).toMatchObject({ total: q.total + 40, lateFee: 40 });
    const b = await ctx.prisma.booking.findUniqueOrThrow({
      where: { number: Number(next.slice(3)) },
    });
    expect(b.lateFeeP).toBe(4000);
    expect(b.totalP).toBe(b.subtotalP + b.waitingFeeP + 4000 - b.discountP);
    expect((await quote(customer, type)).lateFee).toBeUndefined();

    // Delivered and paid: the collecting driver owes it, the first driver gets it off.
    await second.as
      .post('/drivers/me/trip/arrive')
      .send(meta({ queued: true, position: { ...COMMUNITY_1, accuracy: 12 } }))
      .expect(200);
    const proof = photo('delivery');
    await second.as
      .post('/drivers/me/trip/deliver')
      .send(meta({ receivedBy: 'Kwame Asante', photo: proof.info, signature: 'M1 1 L2 2' }))
      .expect(200);
    const link = (await second.as.post('/drivers/me/trip/evidence').send(proof.info).expect(200))
      .body as { url: string; headers: Record<string, string> };
    await request(ctx.http)
      .put(link.url)
      .set('Content-Type', 'image/jpeg')
      .set(link.headers)
      .send(proof.bytes)
      .expect(200);
    await customer.as.post(`/trips/${next}/cash-paid`).expect(200, { ok: true });
    await second.as.post('/drivers/me/trip/cash').send(meta()).expect(200);

    const ledger = ctx.app.get(FeesLedger);
    await ledger.sync(second.userId);
    await ledger.sync(first.userId);
    const feeP = Math.round((b.subtotalP * b.feeBasisPoints) / 10_000);
    expect((await statementOf(second.userId))?.amountP).toBe(feeP - b.discountP + 4000);
    const credited = await statementOf(first.userId);
    expect(credited?.amountP).toBe(-4000);
    expect(
      await ctx.prisma.lateCancelFee.findFirstOrThrow({ where: { customerId: customer.userId } }),
    ).toMatchObject({ chargedBookingId: b.id, creditStatementId: credited?.id });

    // Paid with the trip: the receipt has its line; the admin trip pages say where it went.
    const paid = await customer.as.get(`/trips/${next}`).expect(200);
    expect(paid.body.price).toMatchObject({ total: b.totalP / 100, lateFee: 40 });
    const staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['bookings.view'] }),
    );
    const charged = await staff.get(`/admin/bookings/${next}`).expect(200);
    expect(charged.body.money.lateFee).toBe(40);
    const cancelled = await staff.get(`/admin/bookings/${id}`).expect(200);
    expect(cancelled.body.money.lateCancelFee).toEqual({ amount: 40, state: 'collecting' });
  });

  it('lets staff remove a fee the customer still owes, with a reason', async () => {
    const type = await truckType();
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const d = await driver(type, 'Driver Fee Removed');
    const id = await book(customer, type);
    await takeAndArrive(d);
    await lateCancel(customer, id);

    const viewer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['customers.view'] }),
    );
    const page = await viewer.get(`/admin/customers/${customer.userId}`).expect(200);
    expect(page.body.lateFees).toEqual([
      { id: expect.any(String), amount: 40, trip: id, at: expect.any(String) },
    ]);
    const feeId = page.body.lateFees[0].id as string;
    const path = `/admin/customers/${customer.userId}/late-fees/${feeId}/remove`;
    await viewer.post(path).send({ reason: 'Driver came late' }).expect(403);

    const staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['customers.view', 'customers.change'] }),
    );
    await staff.post(path).send({ reason: ' ' }).expect(422, { code: 'REASON_NEEDED' });
    const after = await staff.post(path).send({ reason: 'Driver came late' }).expect(200);
    expect(after.body.lateFees).toEqual([]);
    // Once more changes nothing.
    await staff.post(path).send({ reason: 'Driver came late' }).expect(200);
    expect(
      await ctx.prisma.auditEvent.count({
        where: { action: 'customer.late_fee_removed', correlationId: feeId },
      }),
    ).toBe(1);

    expect((await quote(customer, type)).lateFee).toBeUndefined();
    const receipt = await customer.as.get(`/trips/${id}`).expect(200);
    expect(receipt.body.cancelled.fee).toBe(0);
    const driverPast = (await d.as.get('/drivers/me/trips').expect(200)).body as {
      id: string;
      lateCancelCredit?: number;
    }[];
    expect(driverPast.find((t) => t.id === id)?.lateCancelCredit).toBeUndefined();
  });
});
