import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { decodeJwt, SignJWT } from 'jose';
import { io, type Socket } from 'socket.io-client';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';
import { TEST_ENV } from '../setup/test-env.js';

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const north = (km: number) => ({
  latitude: ABOSSEY.latitude + km * 0.009,
  longitude: ABOSSEY.longitude,
});
const point = (c: { latitude: number; longitude: number }, agoSec = 0) => ({
  latitude: c.latitude,
  longitude: c.longitude,
  accuracy: 10,
  heading: 90,
  speed: 5,
  at: new Date(Date.now() - agoSec * 1000).toISOString(),
});
const place = (title: string, coord: { latitude: number; longitude: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});
let ipCount = 0;
const nextIp = () => `10.7.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;

type Envelope = { v: number; id: string; at: string; data: Record<string, unknown> };

/** The live channel (Phase 4 step 5, D-054): sign-in, who hears what, and closing. */
describe('live channel (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let url: string;
  const open: Socket[] = [];

  beforeAll(async () => {
    ctx = await createTestApp();
    await ctx.app.listen(0, '127.0.0.1');
    const server = ctx.app.getHttpServer() as unknown as { address(): AddressInfo };
    url = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(() => {
    for (const s of open.splice(0)) s.disconnect();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /** Connects and records every event; resolves once connected, rejects with the refusal. */
  function connect(opts: { token?: string; v?: number; cookie?: string; origin?: string }) {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.origin) headers.origin = opts.origin;
    const s = io(url, {
      path: '/api/v1/live',
      transports: ['websocket'],
      reconnection: false,
      auth: { v: opts.v ?? 1, ...(opts.token && { token: opts.token }) },
      extraHeaders: headers,
    });
    open.push(s);
    const got: { type: string; e: Envelope }[] = [];
    s.onAny((type: string, e: Envelope) => got.push({ type, e }));
    const waitFor = (type: string, pred: (d: Record<string, unknown>) => boolean = () => true) =>
      new Promise<Envelope>((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
          const f = got.find((g) => g.type === type && pred(g.e.data));
          if (f) return resolve(f.e);
          if (Date.now() - t0 > 6000) {
            return reject(new Error(`no ${type}; got ${got.map((g) => g.type).join(', ')}`));
          }
          setTimeout(tick, 25);
        };
        tick();
      });
    const ready = new Promise<void>((resolve, reject) => {
      s.on('connect', () => resolve());
      s.on('connect_error', (e: Error & { data?: { code?: string } }) =>
        reject(new Error(e.data?.code ?? e.message)),
      );
    });
    return { s, got, waitFor, ready };
  }

  async function truckType() {
    const full = `Test live ${randomBytes(3).toString('hex')}`;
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

  async function driver(typeId: string) {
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
        fullName: 'Driver Live',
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
    const res = await who.as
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
    return res.body.bookingId as string;
  }

  it('refuses connections without a valid sign-in, an old version or a strange origin', async () => {
    await expect(connect({}).ready).rejects.toThrow('BAD_ORIGIN');
    await expect(connect({ origin: TEST_ENV.CORS_ORIGINS }).ready).rejects.toThrow('NOT_SIGNED_IN');
    await expect(connect({ token: 'not-a-token' }).ready).rejects.toThrow('NOT_SIGNED_IN');
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    await expect(connect({ token: c.accessToken, v: 99 }).ready).rejects.toThrow('UPDATE_REQUIRED');
    const staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['bookings.view'] }),
    );
    // A signed-in person's cookie, sent from another site.
    await expect(
      connect({ cookie: staff.cookie, origin: 'https://evil.example' }).ready,
    ).rejects.toThrow('BAD_ORIGIN');
    // Three connections per session at most.
    for (let i = 0; i < 3; i += 1) await connect({ token: c.accessToken }).ready;
    await expect(connect({ token: c.accessToken }).ready).rejects.toThrow('TOO_MANY_CONNECTIONS');
  });

  it('tells each person only their own news: offers, trip steps, positions and chat', async () => {
    const type = await truckType();
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const other = await phoneSignIn(ctx, nextIp(), 'customer');
    const d = await driver(type);
    const staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['bookings.view', 'live.view'] }),
    );

    const cs = connect({ token: customer.accessToken });
    const os = connect({ token: other.accessToken });
    const ds = connect({ token: d.accessToken });
    const ss = connect({ cookie: staff.cookie, origin: TEST_ENV.CORS_ORIGINS });
    await Promise.all([cs.ready, os.ready, ds.ready, ss.ready]);
    const hello = await cs.waitFor('hello');
    expect(hello).toMatchObject({
      v: 1,
      id: expect.any(String),
      data: { serverTime: expect.any(String) },
    });

    // Online: staff see the truck appear.
    await d.as
      .post('/drivers/me/online')
      .send({ position: point(north(0.5), 5) })
      .expect(200);
    await ss.waitFor('fleet.changed', (x) => x.driverId === d.userId && x.online === true);

    // A booking rings this driver, and the customer and staff hear the booking moved.
    await book(customer, type);
    const offer = (await ds.waitFor('offer.new')).data as { offerId: string };
    expect(offer.offerId).toEqual(expect.any(String));
    const changed = await cs.waitFor('trip.changed', (x) => x.event === 'offered');
    const number = changed.data.trip as string;
    expect(number).toMatch(/^TX-\d+$/);
    await ss.waitFor('trip.changed', (x) => x.trip === number && x.event === 'offered');

    await d.as.post(`/offers/${offer.offerId}/accept`).expect(200);
    await ds.waitFor('offer.ended', (x) => x.offerId === offer.offerId && x.status === 'accepted');
    await cs.waitFor('trip.changed', (x) => x.event === 'accepted');

    // The truck moves: the customer sees it on their trip; staff on the live map.
    await d.as
      .post('/drivers/me/location')
      .send({ points: [point(north(0.3))] })
      .expect(200);
    const pos = await cs.waitFor('trip.position');
    expect(pos.data).toMatchObject({ trip: number, lat: north(0.3).latitude, heading: 90 });
    await ss.waitFor('fleet.position', (x) => x.driverId === d.userId);

    // Chat reaches the driver.
    await customer.as
      .post(`/trips/${number}/messages`)
      .send({ text: 'I am at the gate' })
      .expect(201);
    await ds.waitFor('chat.message', (x) => x.trip === number);

    // Someone else hears nothing about this trip.
    expect(os.got.filter((g) => g.type !== 'hello').map((g) => g.type)).toEqual([]);
  });

  it('alerts only permitted staff to new complaints and support messages, with ids only', async () => {
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const desk = (permissions: Parameters<typeof createStaff>[1]['permissions']) =>
      createStaff(ctx, { permissions }).then((s) => staffSignIn(ctx, nextIp(), s));
    const complaintsDesk = await desk(['complaints.view']);
    const supportDesk = await desk(['support.view', 'support.change']);
    const bookingsDesk = await desk(['bookings.view', 'complaints.handle']);

    const cs = connect({ cookie: complaintsDesk.cookie, origin: TEST_ENV.CORS_ORIGINS });
    const ss = connect({ cookie: supportDesk.cookie, origin: TEST_ENV.CORS_ORIGINS });
    const bs = connect({ cookie: bookingsDesk.cookie, origin: TEST_ENV.CORS_ORIGINS });
    const ps = connect({ token: customer.accessToken });
    await Promise.all([cs.ready, ss.ready, bs.ready, ps.ready]);

    const secret = `Private words ${randomBytes(4).toString('hex')}`;
    const created = await customer.as
      .post('/complaints')
      .send({ categoryId: 'other', description: `${secret}. My goods were wet.` })
      .expect(201);
    const complaintId = created.body.id as string;
    const fresh = await cs.waitFor('complaint.new', (x) => x.complaintId === complaintId);
    expect(fresh.data).toEqual({ complaintId });
    expect(fresh.id).toBe(`complaint:${complaintId}`);

    await customer.as
      .post(`/complaints/${complaintId}/messages`)
      .send({ text: `${secret} again`, photos: [] })
      .expect(201);
    const msg = await cs.waitFor('complaint.message', (x) => x.complaintId === complaintId);
    expect(msg.data).toEqual({ complaintId });

    await customer.as
      .post('/support/chat')
      .send({ text: `${secret} for support` })
      .expect(201);
    // Other test files write to support at the same time: wait for this customer's request.
    const row = await ctx.prisma.supportRequest.findFirstOrThrow({
      where: { userId: customer.userId },
      include: { messages: true },
    });
    const support = await ss.waitFor('support.message', (x) => x.requestId === row.id);
    const requestId = support.data.requestId as string;
    expect(support.data).toEqual({ requestId });
    expect(row.userId).toBe(customer.userId);
    expect(support.id).toBe(`support_message:${row.messages[0].id}`);

    // A staff reply is not an alert (the desk that sent it refreshes itself).
    await supportDesk.post(`/admin/support/${requestId}/messages`).send({ text: 'Hello' });

    // The counts on the sidebar: each desk only for staff who may see it.
    const counts = (await complaintsDesk.get('/admin/overview/desk').expect(200)).body as Record<
      string,
      unknown
    >;
    expect(counts).toEqual({ complaints: expect.any(Number), support: null, bookings: null });
    expect(counts.complaints).toBeGreaterThanOrEqual(1);
    const supportCounts = (await supportDesk.get('/admin/overview/desk').expect(200))
      .body as Record<string, unknown>;
    expect(supportCounts).toEqual({
      complaints: null,
      support: expect.any(Number),
      bookings: null,
    });
    expect(
      (await bookingsDesk.get('/admin/overview/desk').expect(200)).body as Record<string, unknown>,
    ).toEqual({ complaints: null, support: null, bookings: null });

    await new Promise((r) => setTimeout(r, 300));
    // Other test files run at the same time: look at this complaint and this request only.
    const desks = (got: { type: string; e: Envelope }[]) =>
      got.filter((g) => /^(complaint|support)\./.test(g.type));
    const mine = (got: { type: string; e: Envelope }[]) =>
      desks(got)
        .filter((g) => g.e.data.complaintId === complaintId || g.e.data.requestId === requestId)
        .map((g) => g.type);
    expect(mine(cs.got)).toEqual(['complaint.new', 'complaint.message']);
    expect(mine(ss.got)).toEqual(['support.message']);
    // Each desk hears only its own kind; "Handle" without "See" hears nothing, nor does
    // the person's own app.
    expect(desks(cs.got).filter((g) => g.type.startsWith('support'))).toEqual([]);
    expect(desks(ss.got).filter((g) => g.type.startsWith('complaint'))).toEqual([]);
    expect(desks(bs.got)).toEqual([]);
    expect(desks(ps.got)).toEqual([]);
    // Never the words, the phone number or the person's id.
    for (const g of [...cs.got, ...ss.got]) {
      const raw = JSON.stringify(g.e);
      expect(raw).not.toContain('Private words');
      expect(raw).not.toContain(customer.phone);
      expect(raw).not.toContain(customer.userId);
    }
  });

  it('closes the connection when the person signs out', async () => {
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    const cs = connect({ token: c.accessToken });
    await cs.ready;
    const closed = new Promise<void>((resolve) => cs.s.on('disconnect', () => resolve()));
    await c.as.post('/auth/logout').expect(200);
    const ended = await cs.waitFor('session.ended');
    expect(ended.data).toEqual({ reason: 'signed_out' });
    await closed;
  });

  it('closes the connection when the access token runs out', async () => {
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    const claims = decodeJwt(c.accessToken);
    // The same session, with a token that ends in a second.
    const short = await new SignJWT({ sid: claims.sid })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.sub!)
      .setIssuer('tonx-api')
      .setAudience('customer')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + 1)
      .sign(new TextEncoder().encode(TEST_ENV.AUTH_ACCESS_SECRET));
    const cs = connect({ token: short });
    await cs.ready;
    const ended = await cs.waitFor('session.ended');
    expect(ended.data).toEqual({ reason: 'expired' });
  });

  it('shuts down while phones are connected (development restarts, deploys)', async () => {
    const other = await createTestApp();
    await other.app.listen(0, '127.0.0.1');
    const port = (other.app.getHttpServer() as unknown as { address(): AddressInfo }).address()
      .port;
    const customer = await phoneSignIn(other, nextIp(), 'customer');
    const s = io(`http://127.0.0.1:${port}`, {
      path: '/api/v1/live',
      transports: ['websocket'],
      reconnection: false,
      auth: { v: 1, token: customer.accessToken },
    });
    open.push(s);
    await new Promise<void>((resolve, reject) => {
      s.on('connect', () => resolve());
      s.on('connect_error', reject);
    });
    const dropped = new Promise<string>((resolve) => s.on('disconnect', resolve));
    const closed = await Promise.race([
      other.app.close().then(() => 'closed'),
      new Promise((r) => setTimeout(() => r('still waiting'), 5000)),
    ]);
    expect(closed).toBe('closed');
    expect(await dropped).toBe('io server disconnect');
  });
});
