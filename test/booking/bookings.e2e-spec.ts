import { randomBytes } from 'node:crypto';
import type { CargoType } from '../../src/generated/prisma/client.js';
import { createTestApp } from '../setup/app.js';
import {
  caller,
  createStaff,
  phoneSignIn,
  staffSignIn,
  type SignedInUser,
} from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';
import { uniquePhone } from '../setup/prisma.js';

const IP = '10.4.9.2';

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const KUMASI = { latitude: 6.6885, longitude: -1.6244 };

type Quote = {
  quoteId: string;
  distanceKm: number;
  durationMin: number;
  prices: Record<string, { total: number; eligible: boolean; reason?: string }>;
};

const place = (title: string, coord: { latitude: number; longitude: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});
const key = () => `k_${randomBytes(9).toString('base64url')}`;
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

/** Bookings, journey eligibility and promo codes (Phase 4 step 2, D-050). */
describe('bookings (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let customer: SignedInUser;
  /** Own truck types, so other test files never change what these tests see. */
  let light: string;
  let empty: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    customer = await phoneSignIn(ctx, IP, 'customer');
    const type = (name: string, category: 'light' | 'container' = 'light') =>
      ctx.prisma.truckType.create({
        data: {
          name,
          nameKey: name.toLowerCase(),
          category,
          canCarry: 'Up to 1.5 tonnes',
          goodFor: 'Tests',
          hidden: false,
          sortOrder: 0,
          price: { create: { baseP: 10_000, perKmP: 1_000 } },
        },
      });
    light = (await type('Test booking light')).id;
    empty = (await type('Test booking none')).id;
    await truck(light);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /** A truck with an approved driver; capabilities checked by an admin unless said. */
  async function truck(
    typeId: string,
    o: Partial<{
      verified: boolean;
      maxKm: number | null;
      kg: number;
      cargo: CargoType[];
      longTrips: boolean;
    }> = {},
  ) {
    const plate = uniquePlate().replace(/[\s-]/g, '');
    const v = await ctx.prisma.vehicle.create({
      data: {
        truckTypeId: typeId,
        plate,
        activePlate: plate,
        year: 2018,
        colour: 'White',
        maxLoadKg: o.kg ?? 1500,
        owner: 'driver',
        maxDistanceKm: o.maxKm === undefined ? 300 : o.maxKm,
        cargoTypes: o.cargo ?? ['general', 'building'],
        capabilitiesVerifiedAt: o.verified === false ? null : new Date(),
      },
    });
    const u = await ctx.prisma.user.create({
      data: {
        phone: uniquePhone(),
        phoneVerifiedAt: new Date(),
        driver: {
          create: {
            fullName: 'Test Driver',
            approval: 'approved',
            submittedAt: new Date(),
            approvedAt: new Date(),
            vehicleId: v.id,
            longTrips: o.longTrips ?? true,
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
        },
      },
    });
    return { vehicleId: v.id, userId: u.id };
  }

  const quote = async (who: SignedInUser, body: Record<string, unknown> = {}): Promise<Quote> =>
    (
      await who.as
        .post('/quotes')
        .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1, ...body })
        .expect(200)
    ).body as Quote;

  /** A booking request for this quote, as the app sends it. */
  const request = (q: Quote, over: Record<string, unknown> = {}) => ({
    quoteId: q.quoteId,
    truckTypeId: light,
    pickup: place('Abossey Okai', ABOSSEY),
    dropoff: place('Community 1', COMMUNITY_1),
    stops: [],
    goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
    when: { mode: 'now' },
    quotedTotal: q.prices[light].total,
    ...over,
  });

  const book = (who: SignedInUser, body: object, k = key()) =>
    who.as.post('/bookings').set('Idempotency-Key', k).send(body);

  it('refuses to price a trip that goes nowhere, but not a round trip through a stop', async () => {
    const near = { latitude: ABOSSEY.latitude + 0.0002, longitude: ABOSSEY.longitude };
    const res = await customer.as
      .post('/quotes')
      .send({ pickup: ABOSSEY, dropoff: near })
      .expect(422);
    expect(res.body.code).toBe('SAME_PLACE');
    await quote(customer, { dropoff: near, stops: [COMMUNITY_1] });
  });

  it('marks which truck types can take the journey (Spec §18)', async () => {
    const q = await quote(customer);
    expect(q.prices[light]).toMatchObject({ eligible: true });
    expect(q.prices[light].total).toBeGreaterThan(0);
    // No truck of the type at all.
    expect(q.prices[empty]).toMatchObject({ eligible: false, reason: 'none' });

    // Goods and weight, once chosen.
    const food = await quote(customer, { goods: { kind: 'food', weight: 'under-1t' } });
    expect(food.prices[light]).toMatchObject({ eligible: false, reason: 'goods' });
    const heavy = await quote(customer, { goods: { kind: 'building', weight: 'over-5t' } });
    expect(heavy.prices[light]).toMatchObject({ eligible: false, reason: 'too_heavy' });

    // A long journey (Accra to Kumasi, about 240 km by road).
    const far = await quote(customer, { dropoff: KUMASI });
    expect(far.distanceKm).toBeGreaterThan(200);
    expect(far.prices[light]).toMatchObject({ eligible: true });
    expect(far.prices[empty]).toMatchObject({ eligible: false });
  });

  it('does not trust declarations nobody checked, or a driver who said no to long trips', async () => {
    const t = await ctx.prisma.truckType.create({
      data: {
        name: 'Test booking unverified',
        nameKey: 'test booking unverified',
        category: 'light',
        canCarry: 'x',
        goodFor: 'x',
        hidden: false,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    await truck(t.id, { verified: false });
    const near = await quote(customer);
    expect(near.prices[t.id]).toMatchObject({ eligible: true });
    const far = await quote(customer, { dropoff: KUMASI });
    expect(far.prices[t.id]).toMatchObject({ eligible: false, reason: 'too_far' });

    const shy = await ctx.prisma.truckType.create({
      data: {
        name: 'Test booking short trips',
        nameKey: 'test booking short trips',
        category: 'light',
        canCarry: 'x',
        goodFor: 'x',
        hidden: false,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    await truck(shy.id, { longTrips: false });
    expect((await quote(customer, { dropoff: KUMASI })).prices[shy.id]).toMatchObject({
      eligible: false,
      reason: 'too_far',
    });
  });

  it('books once however often the app sends it', async () => {
    const q = await quote(customer);
    const body = request(q);
    const k = key();
    const first = await book(customer, body, k).expect(201);
    expect(first.body.bookingId).toMatch(/^TX-\d+$/);
    const again = await book(customer, body, k).expect(201);
    expect(again.body.bookingId).toBe(first.body.bookingId);

    // Five at once with one key: still one booking.
    const k2 = key();
    const q2 = await quote(customer);
    const all = await Promise.all(Array.from({ length: 5 }, () => book(customer, request(q2), k2)));
    const ids = new Set(all.map((r) => (r.body as { bookingId: string }).bookingId));
    expect(all.every((r) => r.status === 201)).toBe(true);
    expect(ids.size).toBe(1);
    expect(
      await ctx.prisma.booking.count({
        where: { customerId: customer.userId, idempotencyKey: k2 },
      }),
    ).toBe(1);

    // The same key for a different booking is refused; no key at all too.
    await book(customer, { ...body, goods: { ...body.goods, note: 'Other' } }, k)
      .expect(422)
      .expect((r) => expect(r.body.code).toBe('IDEMPOTENCY_KEY_REUSED'));
    await customer.as.post('/bookings').send(body).expect(400, { code: 'IDEMPOTENCY_KEY_NEEDED' });

    // Stored with the quote's prices, its places in order, and its first event.
    const b = await ctx.prisma.booking.findFirstOrThrow({
      where: { idempotencyKey: k },
      include: { stops: { orderBy: { seq: 'asc' } }, events: true },
    });
    expect(b).toMatchObject({ status: 'requested', subtotalP: 41_000, totalP: 41_000 });
    expect(b.stops.map((s) => s.kind)).toEqual(['pickup', 'dropoff']);
    expect(b.events.map((e) => e.kind)).toEqual(['created']);
    const audit = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'booking.created', resourceId: b.id },
    });
    expect(audit).toMatchObject({ category: 'booking', actorId: customer.userId });
  });

  it('refuses a stale quote, a changed route or price, and a truck that stopped working', async () => {
    const q = await quote(customer);
    await book(customer, request(q, { quotedTotal: 400 }))
      .expect(409)
      .expect((r) => expect(r.body).toEqual({ code: 'PRICE_CHANGED', total: 410 }));
    await book(customer, request(q, { dropoff: place('Kumasi', KUMASI) }))
      .expect(409)
      .expect((r) => expect(r.body.code).toBe('ROUTE_CHANGED'));
    await book(customer, request(q, { truckTypeId: empty, quotedTotal: q.prices[empty].total }))
      .expect(409)
      .expect((r) => expect(r.body).toEqual({ code: 'NOT_ELIGIBLE', reason: 'none' }));

    // The only truck of a type is suspended after the search (§18 H).
    const t = await ctx.prisma.truckType.create({
      data: {
        name: 'Test booking suspended',
        nameKey: 'test booking suspended',
        category: 'light',
        canCarry: 'x',
        goodFor: 'x',
        hidden: false,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    const only = await truck(t.id);
    const q2 = await quote(customer);
    expect(q2.prices[t.id]?.eligible).toBe(true);
    const staff = await createStaff(ctx, { permissions: ['drivers.block'] });
    await ctx.prisma.accountBlock.create({
      data: {
        userId: only.userId,
        scope: 'driver',
        length: 'review',
        reason: 'Test',
        createdById: staff.id,
      },
    });
    await book(customer, request(q2, { truckTypeId: t.id, quotedTotal: q2.prices[t.id].total }))
      .expect(409)
      .expect((r) => expect(r.body.code).toBe('NOT_ELIGIBLE'));

    // The quote ended.
    await ctx.redis.del(`quote:${q.quoteId}`);
    await book(customer, request(q)).expect(409, { code: 'QUOTE_ENDED' });
    // Someone else's quote is not this customer's.
    const other = await phoneSignIn(ctx, IP, 'customer');
    const q3 = await quote(customer);
    await book(other, request(q3)).expect(409, { code: 'QUOTE_ENDED' });
  });

  it('looks for a driver, ends with "no driver", and tries again', async () => {
    const res = await book(customer, request(await quote(customer))).expect(201);
    const id = res.body.bookingId as string;
    const s = await customer.as.get(`/bookings/${id}/status`).expect(200);
    expect(s.body).toMatchObject({ bookingId: id, status: 'searching' });
    expect(s.body.progress).toBeGreaterThan(0);

    // No driver is online near the pickup: when the search window ends, no driver.
    await ctx.prisma.booking.updateMany({
      where: { number: Number(id.slice(3)) },
      data: {
        searchStartedAt: new Date(Date.now() - 3 * 60_000),
        searchEndsAt: new Date(Date.now() - 30_000),
      },
    });
    await customer.as
      .get(`/bookings/${id}/status`)
      .expect(200)
      .expect((r) => expect(r.body.status).toBe('no_driver'));
    await customer.as.post(`/bookings/${id}/retry`).expect(200, { bookingId: id });
    await customer.as
      .get(`/bookings/${id}/status`)
      .expect((r) => expect(r.body.status).toBe('searching'));

    await customer.as.post(`/bookings/${id}/cancel`).send({}).expect(200, { ok: true });
    await customer.as.post(`/bookings/${id}/cancel`).send({}).expect(200, { ok: true });
    await customer.as.post(`/bookings/${id}/retry`).expect(409, { code: 'WRONG_STATE' });
    const summary = await customer.as.get(`/bookings/${id}`).expect(200);
    expect(summary.body).toMatchObject({ bookingId: id, cancelled: true });

    const events = await ctx.prisma.bookingEvent.findMany({
      where: { booking: { number: Number(id.slice(3)) } },
      orderBy: { at: 'asc' },
    });
    expect(events.map((e) => e.kind)).toEqual([
      'created',
      'no_driver_found',
      'search_started',
      'cancelled',
    ]);
    // Nobody else can see it.
    const other = await phoneSignIn(ctx, IP, 'customer');
    await other.as.get(`/bookings/${id}`).expect(404);
  });

  it('books for later, changes the time, and cancels with a reason', async () => {
    const q = await quote(customer);
    const later = { mode: 'later', day: tomorrow(), time: '10:00' };
    const res = await book(customer, request(q, { when: later })).expect(201);
    const id = res.body.bookingId as string;
    await customer.as
      .get(`/bookings/${id}/status`)
      .expect((r) => expect(r.body.status).toBe('scheduled'));
    const active = await customer.as.get('/trips?scope=active').expect(200);
    expect(active.body).toContainEqual(
      expect.objectContaining({ id, listStatus: 'scheduled', truckName: 'Test booking light' }),
    );

    const moved = await customer.as
      .patch(`/bookings/${id}`)
      .send({ when: { day: tomorrow(), time: '14:00' } })
      .expect(200);
    expect(moved.body.when).toEqual({ mode: 'later', day: tomorrow(), time: '14:00' });
    // Too soon or too far ahead.
    const today = new Date().toISOString().slice(0, 10);
    await customer.as
      .patch(`/bookings/${id}`)
      .send({ when: { day: today, time: '00:00' } })
      .expect(422);
    await book(customer, request(q, { when: { mode: 'later', day: '2099-01-01', time: '10:00' } }))
      .expect(422)
      .expect((r) => expect(r.body).toEqual({ code: 'INVALID', field: 'when' }));
    // Up to 7 days ahead, 6:00 to 20:00 on the quarter hour (D-083).
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    for (const time of ['05:45', '20:15', '10:10'])
      await customer.as
        .patch(`/bookings/${id}`)
        .send({ when: { day: tomorrow(), time } })
        .expect(422);
    await customer.as
      .patch(`/bookings/${id}`)
      .send({ when: { day: inDays(8), time: '10:00' } })
      .expect(422);
    await customer.as
      .patch(`/bookings/${id}`)
      .send({ when: { day: inDays(6), time: '19:45' } })
      .expect(200);

    await customer.as
      .post(`/bookings/${id}/cancel`)
      .send({ reason: { code: 'plans_changed' } })
      .expect(200);
    const past = await customer.as.get('/trips?scope=past').expect(200);
    expect(past.body).toContainEqual(
      expect.objectContaining({ id, listStatus: 'cancelled', total: 0 }),
    );
    const b = await ctx.prisma.booking.findFirstOrThrow({ where: { number: Number(id.slice(3)) } });
    expect(b).toMatchObject({ status: 'cancelled_by_customer', cancelReason: 'plans_changed' });
  });

  it('applies promo codes once per customer, and never past their last use', async () => {
    const admin = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['promos.view', 'promos.change'], name: 'Efua Promo' }),
    );
    const code = `T${randomBytes(3).toString('hex').toUpperCase()}`;
    const created = await admin.post('/admin/promos').send({
      code: code.toLowerCase(),
      kind: 'cedis',
      amount: 25,
      maxUses: 2,
      worksOn: 'light',
      lastDay: tomorrow(),
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ code, status: 'live', used: 0, createdBy: 'Efua Promo' });
    await admin
      .post('/admin/promos')
      .send({ code, kind: 'cedis', amount: 25, maxUses: 2, worksOn: 'light', lastDay: tomorrow() })
      .expect(409, { code: 'CODE_TAKEN' });

    const buyer = await phoneSignIn(ctx, IP, 'customer');
    expect((await buyer.as.get('/customers/me/promos').expect(200)).body).toContainEqual(
      expect.objectContaining({ code, discount: 25 }),
    );
    const q = await quote(buyer);
    const checked = await buyer.as
      .post('/promos/check')
      .send({ code: code.toLowerCase(), quoteId: q.quoteId, truckTypeId: light })
      .expect(200);
    expect(checked.body).toMatchObject({ code, discount: 25 });
    expect(checked.body.description).toMatch(/^GH₵ 25 off light trucks\. Ends /);
    await buyer.as
      .post('/promos/check')
      .send({ code: 'NOPE1234' })
      .expect(404, { code: 'PROMO_UNKNOWN' });

    const first = await book(buyer, request(q, { promoCode: code, quotedTotal: 385 })).expect(201);
    await book(buyer, request(await quote(buyer), { promoCode: code, quotedTotal: 385 })).expect(
      409,
      { code: 'PROMO_USED' },
    );
    // Cancelling gives it back.
    await buyer.as
      .post(`/bookings/${first.body.bookingId as string}/cancel`)
      .send({})
      .expect(200);
    await book(buyer, request(await quote(buyer), { promoCode: code, quotedTotal: 385 })).expect(
      201,
    );

    // One use left: two customers at once, one gets it.
    const a = await phoneSignIn(ctx, IP, 'customer');
    const b = await phoneSignIn(ctx, IP, 'customer');
    const [qa, qb] = await Promise.all([quote(a), quote(b)]);
    const both = await Promise.all([
      book(a, request(qa, { promoCode: code, quotedTotal: 385 })),
      book(b, request(qb, { promoCode: code, quotedTotal: 385 })),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 410]);
    const promo = (await admin.get(`/admin/promos/${code}`).expect(200)).body;
    expect(promo).toMatchObject({ used: 2, status: 'ended', givenSoFar: 50 });

    // A budget of GH₵ 40 covers one GH₵ 25 discount: two bookings at once, one gets it (D-062).
    const budget = `B${randomBytes(3).toString('hex').toUpperCase()}`;
    await admin
      .post('/admin/promos')
      .send({
        code: budget,
        kind: 'cedis',
        amount: 25,
        maxUses: 10,
        worksOn: 'all',
        lastDay: tomorrow(),
        budgetCedis: 40,
      })
      .expect(201);
    const c = await phoneSignIn(ctx, IP, 'customer');
    const d = await phoneSignIn(ctx, IP, 'customer');
    const [qc, qd] = await Promise.all([quote(c), quote(d)]);
    const racing = await Promise.all([
      book(c, request(qc, { promoCode: budget, quotedTotal: 385 })),
      book(d, request(qd, { promoCode: budget, quotedTotal: 385 })),
    ]);
    expect(racing.map((r) => r.status).sort()).toEqual([201, 410]);
    expect((await admin.get(`/admin/promos/${budget}`).expect(200)).body).toMatchObject({
      used: 1,
      givenSoFar: 25,
      budgetCedis: 40,
    });

    // A smallest fare is checked against the booking's fare.
    const big = `M${randomBytes(3).toString('hex').toUpperCase()}`;
    await admin
      .post('/admin/promos')
      .send({
        code: big,
        kind: 'cedis',
        amount: 20,
        maxUses: 10,
        worksOn: 'all',
        lastDay: tomorrow(),
        minFareCedis: 1000,
      })
      .expect(201);
    const e = await phoneSignIn(ctx, IP, 'customer');
    const qe = await quote(e);
    const small = await e.as
      .post('/promos/check')
      .send({ code: big, quoteId: qe.quoteId, truckTypeId: light })
      .expect(422);
    expect(small.body).toMatchObject({ code: 'PROMO_MIN_FARE', minFare: 1000 });
    await book(e, request(qe, { promoCode: big, quotedTotal: 385 })).expect(422);

    // Stopping a live code needs a reason, and the app is told it ended.
    const stop = `S${randomBytes(3).toString('hex').toUpperCase()}`;
    await admin
      .post('/admin/promos')
      .send({
        code: stop,
        kind: 'percent',
        amount: 10,
        maxUses: 5,
        worksOn: 'all',
        lastDay: tomorrow(),
      })
      .expect(201);
    await admin
      .post(`/admin/promos/${stop}/stop`)
      .send({ reason: '' })
      .expect(422, { code: 'REASON_NEEDED' });
    await admin
      .post(`/admin/promos/${stop}/stop`)
      .send({ reason: 'Typed the wrong amount' })
      .expect(200);
    await buyer.as
      .post('/promos/check')
      .send({ code: stop })
      .expect(410)
      .expect((r) => expect(r.body.code).toBe('PROMO_ENDED'));
    const audit = await ctx.prisma.auditEvent.findMany({
      where: { resourceType: 'promo', resourceId: { in: [code, stop] } },
    });
    expect(audit.map((e) => e.action).sort()).toEqual([
      'promo.created',
      'promo.created',
      'promo.stopped',
    ]);
  }); // many requests: the e2e config's 30 s ceiling covers a busy machine

  it('shows bookings to staff with bookings.view', async () => {
    const res = await book(customer, request(await quote(customer))).expect(201);
    const id = res.body.bookingId as string;
    const viewer = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['bookings.view'] }),
    );
    const list = await viewer.get(`/admin/bookings?q=${id}&period=today`).expect(200);
    expect(list.body).toEqual({
      rows: [
        expect.objectContaining({
          id,
          truck: 'Test booking light',
          route: 'Abossey Okai to Community 1',
          status: 'no_driver',
          fare: 410,
        }),
      ],
      total: 1,
    });
    const one = await viewer.get(`/admin/bookings/${id}`).expect(200);
    expect(one.body).toMatchObject({
      id,
      status: 'no_driver',
      load: { goods: 'Spare parts', weight: 'Under 1 t', helpers: 0 },
      money: { fare: 410, cashToCollect: 410, adjustments: [] },
      events: [{ text: 'Booked by the customer' }],
    });
    expect(one.body.waitingSince).toBeDefined();
    // TON X pays for promos: the driver keeps the fare less our fee (another test file may
    // be changing the fee at the same time, so it is read back, not assumed).
    const m = one.body.money as { feePct: number; feeDriverOwes: number; driverKeeps: number };
    expect(m.driverKeeps).toBeCloseTo(410 - (410 * m.feePct) / 100, 2);
    expect(m.driverKeeps + m.feeDriverOwes).toBeCloseTo(410, 2);
    await viewer.get('/admin/bookings/TX-1').expect(404);
    const outsider = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['team.view'] }),
    );
    await outsider.get('/admin/bookings').expect(403);
  });

  it('refuses blocked customers and cancels open bookings when the account is deleted', async () => {
    const who = await phoneSignIn(ctx, IP, 'customer');
    const res = await book(who, request(await quote(who))).expect(201);
    const staff = await createStaff(ctx, { permissions: ['customers.change'] });
    await ctx.prisma.accountBlock.create({
      data: {
        userId: who.userId,
        scope: 'customer',
        length: 'review',
        reason: 'Test',
        createdById: staff.id,
      },
    });
    await book(who, request(await quote(who)))
      .expect(403)
      .expect((r) => expect(r.body.code).toBe('BLOCKED'));
    await who.as.delete('/customers/me').expect((r) => expect(r.status).toBeLessThan(300));
    const b = await ctx.prisma.booking.findFirstOrThrow({
      where: { number: Number((res.body.bookingId as string).slice(3)) },
    });
    expect(b).toMatchObject({ status: 'cancelled_by_customer', cancelReason: 'account_deleted' });
    await caller(ctx.http, IP).get('/trips?scope=active').expect(401);
  });
});
