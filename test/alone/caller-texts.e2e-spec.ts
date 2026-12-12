import { randomBytes } from 'node:crypto';
import { DispatchService } from '../../src/dispatch/dispatch.service.js';
import { DeliveryService } from '../../src/notifications/delivery.service.js';
import { noDriver } from '../../src/notifications/notification.rules.js';
import { NotificationsService } from '../../src/notifications/notifications.service.js';
import { PickupReminders } from '../../src/reminders/pickup-reminders.js';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';
import { uniquePhone } from '../setup/prisma.js';
import { eventually } from '../setup/wait.js';

const ABOSSEY = { lat: 5.5568, lng: -0.2253 };
const COMMUNITY_1 = { lat: 5.6698, lng: -0.0166 };
const picked = (title: string, at: { lat: number; lng: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  address: `${title}, ${title} Road, Accra`,
  area: title,
  at,
});
const key = () => `k_${randomBytes(9).toString('base64url')}`;
const tomorrowAt = (hhmm: string) =>
  `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T${hhmm}:00.000Z`;
let ipCount = 0;
const nextIp = () => `10.11.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
let opCount = 0;
const meta = () => ({
  opId: `ct-${Date.now().toString(36)}-${opCount++}`,
  at: new Date().toISOString(),
});
const position = (lat: number, lng: number) => ({
  latitude: lat,
  longitude: lng,
  accuracy: 10,
  heading: 90,
  speed: 5,
  at: new Date(Date.now() - 2000).toISOString(),
});

type Booking = { id: string; status: string; customer: { id: string; phone: string } };

/**
 * D-098: a caller booked by phone hears about their trip by text while not in the app.
 * Alone: any running copy of the API may send a queued text, and this file reads the texts
 * its own copy sent.
 */
describe('texts to callers (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let staff: Awaited<ReturnType<typeof staffSignIn>>;
  let delivery: DeliveryService;

  beforeAll(async () => {
    ctx = await createTestApp();
    delivery = ctx.app.get(DeliveryService);
    staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        permissions: ['bookings.create', 'bookings.view', 'bookings.assign'],
      }),
    );
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const full = `Test caller ${randomBytes(3).toString('hex')}`;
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

  async function onlineDriver(typeId: string, fullName: string) {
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
      .send({ position: position(ABOSSEY.lat + 0.0045, ABOSSEY.lng) })
      .expect(200);
    return { ...d, plate };
  }

  async function bookFor(phone: string, typeId: string, extra: object = {}) {
    const q = (
      await staff
        .post('/admin/bookings/quote')
        .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1, typeId, helpers: 0 })
        .expect(200)
    ).body as { total: number; priceVersion: string };
    return (
      await staff
        .post('/admin/bookings')
        .set('Idempotency-Key', key())
        .send({
          customerPhone: phone,
          customerName: 'Abena Caller',
          pickup: picked('Abossey Okai', ABOSSEY),
          dropoff: picked('Community 1', COMMUNITY_1),
          typeId,
          goods: 'spare-parts',
          weight: 'under-1t',
          helpers: 0,
          findDriver: 'auto',
          priceVersion: q.priceVersion,
          total: q.total,
          ...extra,
        })
        .expect(201)
    ).body as Booking;
  }

  const textsTo = (userId: string) =>
    ctx.prisma.notificationDelivery.count({
      where: { channel: 'sms', notification: { userId, app: 'customer' } },
    });

  it('texts who is coming and the PIN at the pickup; not once they use the app', async () => {
    const type = await truckType();
    const d = await onlineDriver(type, 'Kojo Texter');
    const phone = uniquePhone();
    const trip = await bookFor(phone, type);

    const offer = (await eventually(async () => {
      const r = await d.as.get('/drivers/me/offer').expect(200);
      return r.text ? (r.body as { id: string }) : null;
    }))!;
    await d.as.post(`/offers/${offer.id}/accept`).expect(200);
    await delivery.run();
    const coming = ctx.sms.lastMessageTo(phone) ?? '';
    expect(coming).toMatch(
      new RegExp(
        `^TON X: Kojo, Test caller \\w+ ${d.plate} is coming for trip ${trip.id} at Abossey Okai\\. Driver: 0\\d\\d \\d{3} \\d{4}\\.$`,
      ),
    );

    // At the pickup: the PIN is put in when the text is sent, never saved with it.
    await d.as
      .post('/drivers/me/location')
      .send({ points: [position(ABOSSEY.lat, ABOSSEY.lng)] })
      .expect(200);
    await d.as.post('/drivers/me/trip/arrive').send(meta()).expect(200);
    await delivery.run();
    const b = await ctx.prisma.booking.findUniqueOrThrow({
      where: { number: Number(trip.id.slice(3)) },
    });
    const pin = ctx.app.get(DispatchService).pinOf(b);
    expect(ctx.sms.lastMessageTo(phone)).toBe(
      `TON X: Kojo is at Abossey Okai for trip ${trip.id}. Check the plate ${d.plate}, then give Kojo the loading PIN ${pin}.`,
    );
    const saved = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: trip.customer.id, kind: 'driver_arrived' },
    });
    expect(saved.smsText).toContain('{PIN}');
    expect(saved.smsText).not.toContain(pin);

    // Signed in to the app, they get the app's alerts and no more texts.
    const before = await textsTo(trip.customer.id);
    await phoneSignIn(ctx, nextIp(), 'customer', phone);
    await ctx.app.get(NotificationsService).notify(ctx.prisma, {
      userId: trip.customer.id,
      app: 'customer',
      draft: noDriver({ trip: trip.id }),
      dedupeKey: `test-no-driver:${trip.id}`,
    });
    expect(await textsTo(trip.customer.id)).toBe(before);
  });

  it('texts a later trip’s driver, then a reminder within the hour of the pickup', async () => {
    const type = await truckType();
    const d = await onlineDriver(type, 'Esi Later');
    const phone = uniquePhone();
    const pickupAt = tomorrowAt('10:00');
    const later = await bookFor(phone, type, { pickupAt });
    await staff.post(`/admin/bookings/${later.id}/assign`).send({ driverId: d.userId }).expect(200);
    await delivery.run();
    expect(ctx.sms.lastMessageTo(phone)).toMatch(
      new RegExp(
        `^TON X: Esi, .+ will pick up trip ${later.id} on \\w{3} \\d+ \\w{3} at 10:00 AM at Abossey Okai\\.`,
      ),
    );

    const reminders = ctx.app.get(PickupReminders);
    const at = new Date(pickupAt).getTime();
    // The evening before (D-105): the driver, once, from 18:00 until before 22:00.
    const dayBefore = (h: number) => new Date(at - 10 * 3_600_000 - 24 * 3_600_000 + h * 3_600_000);
    expect(await reminders.eveningBefore(dayBefore(17))).toBe(0);
    expect(await reminders.eveningBefore(dayBefore(19))).toBeGreaterThanOrEqual(1);
    const eveningCount = () =>
      ctx.prisma.notification.count({
        where: { userId: d.userId, title: 'Pickup tomorrow at 10:00 AM' },
      });
    expect(await eveningCount()).toBe(1);
    await reminders.eveningBefore(dayBefore(21));
    await reminders.eveningBefore(dayBefore(23));
    expect(await eveningCount()).toBe(1);
    // Not the customer.
    expect(
      await ctx.prisma.notification.count({
        where: { userId: later.customer.id, title: { startsWith: 'Pickup tomorrow' } },
      }),
    ).toBe(0);

    // Not yet two hours before, then once within the hour.
    expect(await reminders.remind(new Date(at - 2 * 3_600_000))).toBe(0);
    expect(await reminders.remind(new Date(at - 45 * 60_000))).toBeGreaterThanOrEqual(1);
    await reminders.remind(new Date(at - 30 * 60_000));
    // Sent with the clock of the run; it is fresh until the pickup.
    await delivery.run();
    expect(ctx.sms.lastMessageTo(phone)).toMatch(
      new RegExp(`^TON X: Esi, .+ picks up trip ${later.id} at Abossey Okai at 10:00 AM\\.`),
    );
    expect(
      await ctx.prisma.notification.count({
        where: { userId: later.customer.id, kind: 'pickup_reminder' },
      }),
    ).toBe(1);
    // The driver is reminded too, in the driver app (opens the loads booked ahead).
    const forDriver = await ctx.prisma.notification.findMany({
      where: { userId: d.userId, kind: 'pickup_reminder', title: { startsWith: 'Pickup at' } },
    });
    expect(forDriver).toHaveLength(1);
    expect(forDriver[0]).toMatchObject({
      app: 'driver',
      title: 'Pickup at 10:00 AM',
      link: { pathname: '/trips', params: { tab: 'ahead' } },
      smsText: null,
    });
    await d.as.post('/drivers/me/offline').expect(200);
  });
});
