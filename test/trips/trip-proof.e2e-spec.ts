import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { ROLE_TEMPLATES } from '../../src/access/permissions.js';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate, fakeJpeg } from '../setup/drivers.js';

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const KM = 0.009;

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
const nextIp = () => `10.77.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
let opCount = 0;
const op = () => `st-proof-${Date.now().toString(36)}-${opCount++}`;
const meta = (extra: object = {}) => ({ opId: op(), at: new Date().toISOString(), ...extra });

function photo(kind: 'loading_on_truck' | 'loading_tied_down' | 'delivery') {
  const bytes = fakeJpeg(2052);
  return {
    bytes,
    info: {
      id: `ev-proof-${randomBytes(4).toString('hex')}`,
      kind,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      takenAt: new Date().toISOString(),
      bytes: bytes.length,
    },
  };
}
/** Every letter the signature pad may send, with odd spacing: it must come back unchanged. */
const SIGNATURE = 'M10.0 20.0 L30.5 40.0  Q35,45 40,50 C1 2 3 4 5 6 L-1.5 -2 Z M60 60 L61 61';

interface Proof {
  id: string;
  loading: {
    photos: { kind: string; label: string; takenAt: string; receivedAt?: string; url?: string }[];
    pinCheckedAt?: string;
    wrongPins: number;
  };
  delivery: {
    deliveredAt?: string;
    receivedBy?: string;
    signature?: string;
    photo?: { kind: string; url?: string; receivedAt?: string };
    position?: { lat: number; lng: number; source: string; metresFromDropoff: number };
  };
  cash: { amount: number; customerPaidAt?: string; driverConfirmedAt?: string };
  ratings: { byCustomer?: { stars: number }; byDriver?: { stars: number } };
  expiresAt: string;
}

/** ABooking "Proof of delivery" (D-077): staff with evidence access see what the trip left. */
describe('trip proof of delivery (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const full = `Test proof ${randomBytes(3).toString('hex')}`;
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

  async function onTrip() {
    const type = await truckType();
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const d = await driver(type, 'Driver Proof');
    await d.as
      .post('/drivers/me/online')
      .send({
        position: point({ latitude: ABOSSEY.latitude + 0.5 * KM, longitude: ABOSSEY.longitude }, 5),
      })
      .expect(200);
    const q = (
      await customer.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 }).expect(200)
    ).body as { quoteId: string; prices: Record<string, { total: number }> };
    const booked = await customer.as
      .post('/bookings')
      .set('Idempotency-Key', key())
      .send({
        quoteId: q.quoteId,
        truckTypeId: type,
        pickup: place('Abossey Okai', ABOSSEY),
        dropoff: place('Community 1', COMMUNITY_1),
        stops: [],
        goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
        when: { mode: 'now' },
        quotedTotal: q.prices[type].total,
      })
      .expect(201);
    const id = booked.body.bookingId as string;
    const offer = (await d.as.get('/drivers/me/offer').expect(200)).body as { id: string };
    await d.as.post(`/offers/${offer.id}/accept`).expect(200);
    return { customer, d, id };
  }

  async function sendPhoto(d: SignedInUser, p: ReturnType<typeof photo>) {
    const link = (await d.as.post('/drivers/me/trip/evidence').send(p.info).expect(200)).body as {
      url: string;
      headers: Record<string, string>;
    };
    await request(ctx.http)
      .put(link.url)
      .set('Content-Type', 'image/jpeg')
      .set(link.headers)
      .send(p.bytes)
      .expect(200);
  }

  async function bytesAt(url: string) {
    const res = await fetch(url);
    expect(res.status).toBe(200);
    return Buffer.from(await res.arrayBuffer());
  }

  it('gives staff with evidence access every part of the proof, with working links', async () => {
    const { customer, d, id } = await onTrip();
    const bookingId = (
      await ctx.prisma.booking.findUniqueOrThrow({ where: { number: Number(id.slice(3)) } })
    ).id;
    const support = await createStaff(ctx, {
      permissions: ROLE_TEMPLATES.support,
      role: 'support',
      name: 'Efua Support',
    });
    const staff = await staffSignIn(ctx, nextIp(), support);

    // Before the trip starts there is nothing to show yet, and that is not an error.
    const empty = (await staff.post(`/admin/bookings/${id}/proof/open`).expect(200)).body as Proof;
    expect(empty).toMatchObject({
      id,
      loading: { photos: [], wrongPins: 0 },
      delivery: {},
      ratings: {},
    });

    // Pickup: one wrong PIN, then the right one with two photos (sent afterwards).
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(ABOSSEY)] })
      .expect(200);
    await d.as.post('/drivers/me/trip/arrive').send(meta()).expect(200);
    const pin = (await customer.as.get(`/trips/${id}`).expect(200)).body.pin as string;
    const onTruck = photo('loading_on_truck');
    const tied = photo('loading_tied_down');
    const photos = [tied.info, onTruck.info];
    await d.as
      .post('/drivers/me/trip/start')
      .send(meta({ pin: pin === '0000' ? '1111' : '0000', photos }))
      .expect(422);
    await d.as.post('/drivers/me/trip/start').send(meta({ pin, photos })).expect(200);
    await sendPhoto(d, onTruck);
    await sendPhoto(d, tied);

    // The drop-off: the truck's saved track ends 40 m from the pin.
    await d.as
      .post('/drivers/me/trip/arrive')
      .send(meta({ queued: true, position: { ...COMMUNITY_1, accuracy: 8 } }))
      .expect(200);
    await ctx.prisma.driverLocationPoint.create({
      data: {
        bookingId,
        driverId: d.userId,
        lat: COMMUNITY_1.latitude + 0.00036,
        lng: COMMUNITY_1.longitude,
        accuracyM: 9,
        recordedAt: new Date(),
      },
    });
    const proofPhoto = photo('delivery');
    await d.as
      .post('/drivers/me/trip/deliver')
      .send(
        meta({
          receivedBy: 'Kwame Asante',
          photo: proofPhoto.info,
          signature: SIGNATURE,
          position: { ...COMMUNITY_1, accuracy: 6 },
        }),
      )
      .expect(200);

    // Delivered, the photo still on its way: shown without a link.
    const waiting = (await staff.post(`/admin/bookings/${id}/proof/open`).expect(200))
      .body as Proof;
    expect(waiting.delivery.photo).toEqual(
      expect.objectContaining({ kind: 'delivery', label: 'Delivery photo' }),
    );
    expect(waiting.delivery.photo?.url).toBeUndefined();
    expect(waiting.delivery.photo?.receivedAt).toBeUndefined();

    // The photo arrives; the cash from both sides; both ratings.
    await sendPhoto(d, proofPhoto);
    await customer.as.post(`/trips/${id}/cash-paid`).expect(200);
    await d.as.post('/drivers/me/trip/cash').send(meta()).expect(200);
    // The audit record names the driver.
    const completed = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'booking.completed', actorId: d.userId },
      orderBy: { seq: 'desc' },
    });
    const dName = await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { userId: d.userId } });
    expect(completed.actorName).toBe(dName.fullName);
    await customer.as
      .post(`/trips/${id}/rating`)
      .send({ stars: 5, tags: ['On time'], comment: 'Careful driver' })
      .expect(200);
    await d.as
      .post('/drivers/me/trip/rating')
      .send(meta({ stars: 4, tags: ['Ready on time'], comment: '' }))
      .expect(200);

    const before = Date.now();
    const proof = (await staff.post(`/admin/bookings/${id}/proof/open`).expect(200)).body as Proof;
    expect(proof).toMatchObject({
      id,
      loading: {
        photos: [
          { kind: 'loading_on_truck', label: 'Goods on the truck', receivedAt: expect.any(String) },
          { kind: 'loading_tied_down', label: 'Load tied down', receivedAt: expect.any(String) },
        ],
        pinCheckedAt: expect.any(String),
        wrongPins: 1,
      },
      delivery: {
        deliveredAt: expect.any(String),
        receivedBy: 'Kwame Asante',
        photo: { kind: 'delivery', receivedAt: expect.any(String) },
        position: { source: 'track', metresFromDropoff: 40 },
      },
      cash: {
        customerPaidAt: expect.any(String),
        driverConfirmedAt: expect.any(String),
      },
      ratings: { byCustomer: { stars: 5 }, byDriver: { stars: 4 } },
    });
    // The signature, exactly as the driver's phone sent it.
    expect(proof.delivery.signature).toBe(SIGNATURE);
    const row = await ctx.prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(proof.delivery.signature).toBe(row.signature);
    expect(proof.cash.amount).toBe(row.totalP / 100);
    // The links open the very files the driver sent, for LINK_SECONDS.
    const [a, b] = proof.loading.photos;
    expect(await bytesAt(a.url!)).toEqual(onTruck.bytes);
    expect(await bytesAt(b.url!)).toEqual(tied.bytes);
    expect(await bytesAt(proof.delivery.photo!.url!)).toEqual(proofPhoto.bytes);
    const expires = Date.parse(proof.expiresAt);
    expect(expires).toBeGreaterThanOrEqual(before + 299_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 301_000);

    // Every opening is a security record on the trip.
    const opened = await ctx.prisma.auditEvent.findMany({
      where: { action: 'booking.proof_viewed', bookingId, actorId: support.id },
      orderBy: { seq: 'asc' },
    });
    expect(opened).toHaveLength(3);
    expect(opened[2]).toMatchObject({
      category: 'booking',
      security: true,
      resourceName: id,
      customerId: customer.userId,
      driverId: d.userId,
    });
  });

  it('is refused without evidence access, and 404 for an unknown trip', async () => {
    const { id } = await onTrip();
    for (const permissions of [
      ['bookings.view'] as const,
      ['complaints.evidence'] as const,
      ROLE_TEMPLATES.dispatcher,
      ROLE_TEMPLATES.finance,
    ]) {
      const s = await createStaff(ctx, { permissions });
      const as = await staffSignIn(ctx, nextIp(), s);
      await as.post(`/admin/bookings/${id}/proof/open`).expect(403, { code: 'NOT_ALLOWED' });
      const denied = await ctx.prisma.auditEvent.findFirst({
        where: { action: 'access.denied', actorId: s.id },
      });
      expect(denied).toMatchObject({ security: true });
    }
    const owner = await createStaff(ctx, { permissions: ROLE_TEMPLATES.owner, role: 'owner' });
    const as = await staffSignIn(ctx, nextIp(), owner);
    await as.post(`/admin/bookings/${id}/proof/open`).expect(200);
    await as.post('/admin/bookings/TX-999999999/proof/open').expect(404, { code: 'NOT_FOUND' });
    await as.post('/admin/bookings/nope/proof/open').expect(404, { code: 'NOT_FOUND' });
  });
});
