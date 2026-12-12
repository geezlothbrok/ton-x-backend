import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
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
const op = () => `st-receipt-${Date.now().toString(36)}-${opCount++}`;
const meta = (extra: object = {}) => ({ opId: op(), at: new Date().toISOString(), ...extra });

function photo(kind: 'loading_on_truck' | 'loading_tied_down' | 'delivery') {
  const bytes = fakeJpeg(2052);
  return {
    bytes,
    info: {
      id: `ev-receipt-${randomBytes(4).toString('hex')}`,
      kind,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      takenAt: new Date().toISOString(),
      bytes: bytes.length,
    },
  };
}
/** "Download PDF" on the receipt: a short-lived link the phone's browser can open. */
describe('receipt PDF (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const full = `Test receipt ${randomBytes(3).toString('hex')}`;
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

  /** A trip with a driver; `beforeAccept` runs while the driver still has the offer. */
  async function onTrip(
    beforeAccept?: (customer: SignedInUser, d: SignedInUser, id: string) => Promise<void>,
  ) {
    const type = await truckType();
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const d = await driver(type, 'Driver Receipt');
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
    await beforeAccept?.(customer, d, id);
    await d.as.post(`/offers/${offer.id}/accept`).expect(200);
    return { customer, d, id };
  }

  async function paid() {
    const { customer, d, id } = await onTrip();
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(ABOSSEY)] })
      .expect(200);
    await d.as.post('/drivers/me/trip/arrive').send(meta()).expect(200);
    const pin = (await customer.as.get(`/trips/${id}`).expect(200)).body.pin as string;
    const photos = [photo('loading_on_truck').info, photo('loading_tied_down').info];
    await d.as.post('/drivers/me/trip/start').send(meta({ pin, photos })).expect(200);
    await d.as
      .post('/drivers/me/trip/arrive')
      .send(meta({ queued: true, position: { ...COMMUNITY_1, accuracy: 8 } }))
      .expect(200);
    await d.as
      .post('/drivers/me/trip/deliver')
      .send(
        meta({
          receivedBy: 'Ama Owusu',
          photo: photo('delivery').info,
          signature: 'M10 20 L30 40',
          position: { ...COMMUNITY_1, accuracy: 6 },
        }),
      )
      .expect(200);
    return { customer, d, id };
  }

  it("shows the customer's photo to their driver once they have the trip (D-107)", async () => {
    const { customer, d } = await onTrip();
    const trip = async () =>
      (await d.as.get('/drivers/me/trip').expect(200)).body as {
        customer: { photoUrl?: string };
      };
    expect((await trip()).customer).not.toHaveProperty('photoUrl');
    await customer.as
      .put('/customers/me/photo')
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg(2052))
      .expect(200);
    expect((await trip()).customer.photoUrl).toEqual(expect.any(String));
  });

  it("shows the driver's checked selfie as their photo to the customer and to them (D-108)", async () => {
    const { customer, d, id } = await onTrip();
    const driverOf = async () =>
      (await customer.as.get(`/trips/${id}`).expect(200)).body.driver as { photoUrl?: string };
    const profile = async () =>
      (await d.as.get('/drivers/me/profile').expect(200)).body as { photoUrl?: string };
    // No selfie on file: initials only.
    expect(await driverOf()).not.toHaveProperty('photoUrl');
    expect(await profile()).not.toHaveProperty('photoUrl');

    const key = `drivers/${d.userId}/selfie/${randomBytes(8).toString('hex')}.jpg`;
    await ctx.prisma.driverFile.create({
      data: {
        driverId: d.userId,
        kind: 'selfie',
        storageKey: key,
        contentType: 'image/jpeg',
        sizeBytes: 2052,
        sha256: createHash('sha256').update(key).digest('hex'),
      },
    });
    expect((await driverOf()).photoUrl).toContain(key);
    expect((await profile()).photoUrl).toContain(key);
  });

  it('takes photos of the goods for the driver and staff, up to 6, until the trip starts (D-110)', async () => {
    const { customer, d, id } = await onTrip();
    const add = (who: typeof customer, body: Buffer, type = 'image/jpeg') =>
      who.as.post(`/trips/${id}/load-photos`).set('Content-Type', type).send(body);

    // Only the trip's customer, and only photos.
    const other = await phoneSignIn(ctx, nextIp(), 'customer');
    await add(other, fakeJpeg(2052)).expect(404, { code: 'NOT_FOUND' });
    await add(customer, Buffer.from('not a photo at all')).expect(422);

    const first = (await add(customer, fakeJpeg(2052)).expect(200)).body as { count: number };
    expect(first.count).toBe(1);

    // The driver who has the trip sees it, and so does staff on the booking page.
    const driverSees = async () =>
      ((await d.as.get('/drivers/me/trip').expect(200)).body as { loadPhotos: { url: string }[] })
        .loadPhotos;
    const booking = await ctx.prisma.booking.findFirstOrThrow({
      where: { number: Number(id.replace('TX-', '')) },
    });
    expect(await driverSees()).toEqual([
      { id: expect.any(String), url: expect.stringContaining(`trips/${booking.id}/load/`) },
    ]);
    const staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['bookings.view'] }),
    );
    const page = (await staff.get(`/admin/bookings/${id}`).expect(200)).body as {
      loadPhotos: { url: string }[];
    };
    expect(page.loadPhotos).toHaveLength(1);

    // At most 6.
    for (let n = 2; n <= 6; n++) await add(customer, fakeJpeg(2052 + n)).expect(200);
    await add(customer, fakeJpeg(3000)).expect(409, { code: 'TOO_MANY_PHOTOS', most: 6 });
    expect(await driverSees()).toHaveLength(6);
    expect(await ctx.prisma.bookingPhoto.count({ where: { bookingId: booking.id } })).toBe(6);
  });

  it('shows the photos of the goods on the offer too, as they arrive (D-110)', async () => {
    await onTrip(async (customer, d, id) => {
      const offerPhotos = async () =>
        ((await d.as.get('/drivers/me/offer').expect(200)).body as { loadPhotos: unknown[] })
          .loadPhotos;
      expect(await offerPhotos()).toEqual([]);
      await customer.as
        .post(`/trips/${id}/load-photos`)
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg(2052))
        .expect(200);
      expect(await offerPhotos()).toEqual([{ id: expect.any(String), url: expect.any(String) }]);
    });
  });

  it('refuses photos of the goods once the trip started, and deletes them with the account (D-110)', async () => {
    const { customer, id } = await paid();
    const booking = await ctx.prisma.booking.findFirstOrThrow({
      where: { number: Number(id.replace('TX-', '')) },
    });
    await customer.as
      .post(`/trips/${id}/load-photos`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg(2052))
      .expect(409, { code: 'WRONG_STATE' });

    // One added earlier (made here directly), then the account is deleted.
    await ctx.prisma.bookingPhoto.create({
      data: {
        bookingId: booking.id,
        storageKey: `trips/${booking.id}/load/${randomBytes(6).toString('hex')}.jpg`,
        contentType: 'image/jpeg',
        sizeBytes: 2052,
        sha256: createHash('sha256').update(id).digest('hex'),
      },
    });
    await customer.as.delete('/customers/me').expect((r) => expect(r.status).toBeLessThan(300));
    expect(await ctx.prisma.bookingPhoto.count({ where: { bookingId: booking.id } })).toBe(0);
    // The trip itself stays for the records.
    expect(await ctx.prisma.booking.count({ where: { id: booking.id } })).toBe(1);
  });

  it('makes a PDF for a paid trip, only for its customer, through a link that ends', async () => {
    const { customer, d, id } = await paid();

    // Delivered but not paid yet: no receipt.
    await customer.as.post(`/trips/${id}/receipt-link`).expect(409, { code: 'NOT_FINISHED' });
    await d.as.post('/drivers/me/trip/cash').send(meta()).expect(200);

    // Someone else's trip is not found.
    const other = await phoneSignIn(ctx, nextIp(), 'customer');
    await other.as.post(`/trips/${id}/receipt-link`).expect(404);

    const link = (await customer.as.post(`/trips/${id}/receipt-link`).expect(200)).body as {
      path: string;
      fileName: string;
      expiresAt: string;
    };
    expect(link.path).toMatch(/^\/receipts\/[A-Za-z0-9_-]+\.[a-f0-9]{64}$/);
    expect(link.fileName).toBe(`TONX-receipt-${id}.pdf`);
    const minutes = (Date.parse(link.expiresAt) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(4);
    expect(minutes).toBeLessThanOrEqual(5);

    // No sign-in needed: the link is the key.
    const res = await request(ctx.http)
      .get(`/api/v1${link.path}`)
      .buffer(true)
      .parse((r, cb) => {
        const parts: Buffer[] = [];
        r.on('data', (c: Buffer) => parts.push(c));
        r.on('end', () => cb(null, Buffer.concat(parts)));
      })
      .expect(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(`inline; filename="TONX-receipt-${id}.pdf"`);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const pdf = res.body as Buffer;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(10_000);

    // A changed token, or one past its time, does not open.
    const [payload, sig] = link.path.slice('/receipts/'.length).split('.');
    const flipped = `${payload}.${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`;
    await request(ctx.http).get(`/api/v1/receipts/${flipped}`).expect(410, { code: 'LINK_ENDED' });
    const claim = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { e: number };
    const forged = Buffer.from(JSON.stringify({ ...claim, t: 'TX-1' })).toString('base64url');
    await request(ctx.http).get(`/api/v1/receipts/${forged}.${sig}`).expect(410);
  });
});
