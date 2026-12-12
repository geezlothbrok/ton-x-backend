import { createHash, randomBytes } from 'node:crypto';
import { EmailDeliveryService } from '../../src/email/email-delivery.service.js';
import { LogEmailSender } from '../../src/email/email.module.js';
import { createTestApp } from '../setup/app.js';
import { phoneSignIn } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';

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
const nextIp = () => `10.78.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
let opCount = 0;
const op = () => `st-receipt-email-${Date.now().toString(36)}-${opCount++}`;
const meta = (extra: object = {}) => ({ opId: op(), at: new Date().toISOString(), ...extra });

function photo(kind: 'loading_on_truck' | 'loading_tied_down' | 'delivery') {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2048)]);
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
/**
 * The receipt by email after a completed trip (D-100). Runs alone: any running copy of the
 * app sends the email outbox, so only here does this copy's log get the email.
 */
describe('receipt email (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const full = `Test receipt email ${randomBytes(3).toString('hex')}`;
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
    const d = await driver(type, 'Driver Receipt Email');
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

  const sent = () => ctx.app.get(EmailDeliveryService).run();
  const inbox = () => ctx.app.get(LogEmailSender);

  it('emails the receipt with its PDF once the cash is in, to customers who gave an email', async () => {
    const { customer, d, id } = await paid();
    const to = `ama.${randomBytes(4).toString('hex')}@tonx.test`;
    await customer.as
      .post('/customers/me/profile')
      .send({ fullName: 'Ama Owusu', email: to })
      .expect(200);
    await d.as.post('/drivers/me/trip/cash').send(meta()).expect(200);
    await sent();

    const e = inbox().lastEmailTo(to);
    expect(e?.subject).toBe(`Your TON X receipt for trip ${id}`);
    expect(e?.text).toContain('Hello Ama,');
    expect(e?.text).toContain('Abossey Okai to Community 1');
    expect(e?.attachments).toHaveLength(1);
    const pdf = e!.attachments![0];
    expect(pdf.fileName).toBe(`TONX-receipt-${id}.pdf`);
    expect(pdf.contentType).toBe('application/pdf');
    expect(pdf.content.subarray(0, 5).toString()).toBe('%PDF-');

    // Once per trip.
    const b = await ctx.prisma.booking.findUniqueOrThrow({
      where: { number: Number(id.slice(3)) },
    });
    const rows = await ctx.prisma.emailOutbox.findMany({ where: { bookingId: b.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'receipt', status: 'sent' });
  });

  it('sends nothing with "Email receipts" off, or without an email', async () => {
    const off = await paid();
    const to = `kofi.${randomBytes(4).toString('hex')}@tonx.test`;
    await off.customer.as
      .post('/customers/me/profile')
      .send({ fullName: 'Kofi Mensah', email: to })
      .expect(200);
    await off.customer.as
      .patch('/customers/me/settings')
      .send({ emailReceipts: false })
      .expect(200);
    await off.d.as.post('/drivers/me/trip/cash').send(meta()).expect(200);

    const none = await paid();
    await none.d.as.post('/drivers/me/trip/cash').send(meta()).expect(200);
    await sent();

    expect(inbox().lastEmailTo(to)).toBeUndefined();
    for (const t of [off.id, none.id]) {
      const b = await ctx.prisma.booking.findUniqueOrThrow({
        where: { number: Number(t.slice(3)) },
      });
      expect(await ctx.prisma.emailOutbox.count({ where: { bookingId: b.id } })).toBe(0);
    }
  });
});
