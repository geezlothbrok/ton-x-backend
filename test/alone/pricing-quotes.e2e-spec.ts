import { createTestApp } from '../setup/app.js';
import {
  caller,
  createStaff,
  phoneSignIn,
  staffSignIn,
  type SignedInUser,
} from '../setup/clients.js';

const IP = '10.4.9.1';

type Admin = Awaited<ReturnType<typeof staffSignIn>>;
type Truck = {
  typeId: string;
  name: string;
  base: number | null;
  perKm: number | null;
  hidden: boolean;
};
type Pricing = {
  rules: Record<string, number>;
  trucks: Truck[];
  updatedAt: string;
  updatedBy: string;
};

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };

/**
 * Prices, the customer truck list, quotes and place search (Phase 4 step 1, D-049). Runs
 * alone (test/alone): saving prices changes our fee and the price version every quote and
 * staff booking in other files depends on, so a booking there could meet PRICE_CHANGED
 * whenever the two overlapped (more often on a busy machine). The starting prices are put
 * back at the end.
 */
describe('pricing and quotes (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let start: Pricing;
  let finance: Admin;
  let looker: Admin;
  let customer: SignedInUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    finance = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, {
        permissions: ['pricing.view', 'pricing.change'],
        name: 'Akosua Boateng',
      }),
    );
    looker = await staffSignIn(ctx, IP, await createStaff(ctx, { permissions: ['pricing.view'] }));
    customer = await phoneSignIn(ctx, IP, 'customer');
    start = await pricing();
  });
  afterAll(async () => {
    // Put the starting prices back for the files after this one.
    const now = await pricing();
    await finance
      .put('/admin/pricing')
      .send({ ...bodyFrom(start), basedOn: now.updatedAt, confirmBig: true })
      .expect(200);
    await ctx.app.close();
  });

  const pricing = async () => (await finance.get('/admin/pricing').expect(200)).body as Pricing;
  const bodyFrom = (p: Pricing) => ({
    rules: { ...p.rules },
    trucks: p.trucks.map(({ typeId, base, perKm }) => ({ typeId, base, perKm })),
    basedOn: p.updatedAt,
    confirmBig: false,
  });

  it('shows the starting prices; looking needs pricing.view, saving pricing.change', async () => {
    const p = (await looker.get('/admin/pricing').expect(200)).body as Pricing;
    expect(p.rules).toEqual({
      feePct: 15,
      freeLoadingMin: 30,
      waitingPerMin: 1,
      helperEach: 50,
      lateCancel: 40,
      busyMax: 1.5,
    });
    // Other test files add "Test …" types at the same time.
    expect(p.trucks.filter((t) => !t.name.startsWith('Test '))).toHaveLength(15);
    expect(p.trucks.find((t) => t.name === 'Kia Bongo')).toMatchObject({ base: 80, perKm: 9 });
    await looker.put('/admin/pricing').send(bodyFrom(p)).expect(403);
    const nobody = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['customers.view'] }),
    );
    await nobody.get('/admin/pricing').expect(403);
  });

  it('saves a small change at once and records it in plain words', async () => {
    const p = await pricing();
    const body = bodyFrom(p);
    const rhino = body.trucks.find(
      (t) => p.trucks.find((x) => x.typeId === t.typeId)!.name === 'Rhino',
    )!;
    rhino.perKm = 18; // 17 → 18 is under 25%
    const saved = (await finance.put('/admin/pricing').send(body).expect(200)).body as Pricing;
    expect(saved.trucks.find((t) => t.name === 'Rhino')!.perKm).toBe(18);
    expect(saved.updatedBy).toBe('Akosua Boateng');
    expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(p.updatedAt));

    const list = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'pricing.changed' },
      orderBy: { seq: 'desc' },
    });
    expect(list.changes).toEqual([
      {
        field: `${rhino.typeId}.perKm`,
        label: 'Rhino price per km',
        before: 'GH₵ 17',
        after: 'GH₵ 18',
      },
    ]);

    // The page started before this save: nothing is saved, and it says who saved.
    await finance
      .put('/admin/pricing')
      .send(bodyFrom(p))
      .expect(409, { code: 'CHANGED_SINCE', by: 'Akosua Boateng' });
  });

  it('asks again for a big change or any change to our fee', async () => {
    let p = await pricing();
    const body = bodyFrom(p);
    // A named type: other test files add "Test …" types that sort first and use their prices.
    const mini = body.trucks.find(
      (t) => t.typeId === p.trucks.find((x) => x.name === 'Mini truck')!.typeId,
    )!;
    mini.base = (mini.base ?? 0) * 2;
    await finance.put('/admin/pricing').send(body).expect(409, { code: 'BIG_CHANGE' });
    await finance
      .put('/admin/pricing')
      .send({ ...body, confirmBig: true })
      .expect(200);

    p = await pricing();
    const fee = bodyFrom(p);
    fee.rules.feePct = 16;
    await finance.put('/admin/pricing').send(fee).expect(409, { code: 'BIG_CHANGE' });
    const saved = await finance
      .put('/admin/pricing')
      .send({ ...fee, confirmBig: true })
      .expect(200);
    expect(saved.body.rules.feePct).toBe(16);
    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'pricing.changed' },
      orderBy: { seq: 'desc' },
    });
    expect(audit.reason).toBe('Big change, confirmed on the warning');
  });

  it('refuses prices outside the ranges and a shown type without a price', async () => {
    const p = await pricing();
    const miniId = p.trucks.find((x) => x.name === 'Mini truck')!.typeId;
    const pick = (b: ReturnType<typeof bodyFrom>) => b.trucks.find((t) => t.typeId === miniId)!;
    const bad = bodyFrom(p);
    pick(bad).perKm = 9.555;
    await finance.put('/admin/pricing').send(bad).expect(400);
    const tooHigh = bodyFrom(p);
    tooHigh.rules.feePct = 31;
    await finance.put('/admin/pricing').send(tooHigh).expect(400);
    const none = bodyFrom(p);
    pick(none).base = null;
    pick(none).perKm = null;
    const res = await finance.put('/admin/pricing').send(none);
    expect(res.body).toEqual({ code: 'INVALID', field: miniId });
    expect(res.status).toBe(422);
  });

  it('lists the truck types customers can book, with prices and the helper price', async () => {
    const res = await caller(ctx.http, IP).get('/trucks/catalog').expect(200);
    const { categories, truckTypes, helperEach } = res.body as {
      categories: { id: string; defaultTruckTypeId: string }[];
      truckTypes: { id: string; name: string; image: string; baseFare: number; perKm: number }[];
      helperEach: number;
    };
    expect(categories.map((c) => c.id)).toEqual(['light', 'cargo', 'towing', 'container']);
    const kia = truckTypes.find((t) => t.name === 'Kia Bongo')!;
    expect(categories[0].defaultTruckTypeId).toBe(kia.id);
    expect(kia).toMatchObject({ image: 'light-kia-bongo', baseFare: 80, perKm: 9 });
    expect(helperEach).toBe(50);

    // Shown but without a price, or priced but hidden: not offered (own test types, so
    // other test files are not affected).
    const unpriced = await ctx.prisma.truckType.create({
      data: {
        name: 'Test unpriced',
        nameKey: 'test unpriced',
        category: 'cargo',
        canCarry: 'x',
        goodFor: 'x',
        hidden: false,
      },
    });
    const hidden = await ctx.prisma.truckType.create({
      data: {
        name: 'Test hidden priced',
        nameKey: 'test hidden priced',
        category: 'cargo',
        canCarry: 'x',
        goodFor: 'x',
        hidden: true,
        price: { create: { baseP: 10000, perKmP: 1000 } },
      },
    });
    const after = await caller(ctx.http, IP).get('/trucks/catalog').expect(200);
    const ids = (after.body.truckTypes as { id: string }[]).map((t) => t.id);
    expect(ids).not.toContain(unpriced.id);
    expect(ids).not.toContain(hidden.id);
  });

  it('works out every fare on the server from the saved prices and the road distance', async () => {
    const res = await customer.as
      .post('/quotes')
      .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1, helpers: 2 })
      .expect(200);
    // The design's trip: Abossey Okai to Community 1 Market, 31 km, 55 min.
    expect(res.body).toMatchObject({ distanceKm: 31, durationMin: 55, estimate: true });
    // The estimate has no road line: the price screen draws straight lines (D-076).
    expect(res.body).not.toHaveProperty('routePolyline');
    expect(res.body.quoteId).toMatch(/^q_/);
    const kia = await ctx.prisma.truckType.findFirstOrThrow({ where: { name: 'Kia Bongo' } });
    // 80 + 31 × 9 + 2 helpers × 50
    expect(res.body.prices[kia.id]).toMatchObject({
      total: 459,
      baseFare: 80,
      distanceFare: 279,
      helpersFare: 100,
    });
    // The quote is kept for the booking (step 2), for this customer only.
    const saved = await ctx.redis.get(`quote:${res.body.quoteId as string}`);
    expect(JSON.parse(saved!)).toMatchObject({ userId: customer.userId, distanceKm: 31 });
  });

  it('sends the road line with the quote when the route has one (D-076)', async () => {
    // With Google, the one request that measures the road also gives its line, and the
    // route is kept in Redis with it. Tests never reach Google (MAPS_PROVIDER=estimate),
    // so the kept route is put there as Google's answer leaves it.
    const pickup = { latitude: 5.5712, longitude: -0.2101 };
    const dropoff = { latitude: 5.6201, longitude: -0.1702 };
    const line = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
    const key = `route:${[pickup, dropoff]
      .map((p) => `${p.latitude.toFixed(4)},${p.longitude.toFixed(4)}`)
      .join('|')}`;
    await ctx.redis.set(
      key,
      JSON.stringify({ distanceM: 12_600, durationS: 1_560, estimate: false, polyline: line }),
      'EX',
      60,
    );
    try {
      const res = await customer.as.post('/quotes').send({ pickup, dropoff }).expect(200);
      expect(res.body).toMatchObject({
        distanceKm: 13,
        durationMin: 26,
        estimate: false,
        routePolyline: line,
      });
      // The booking reads the saved quote, which does not keep the line.
      const saved = await ctx.redis.get(`quote:${res.body.quoteId as string}`);
      expect(JSON.parse(saved!)).not.toHaveProperty('routePolyline');
    } finally {
      await ctx.redis.del(key);
    }
  });

  it('refuses points outside Ghana, too many stops or helpers, and other apps', async () => {
    await customer.as
      .post('/quotes')
      .send({ pickup: { latitude: 51.5, longitude: -0.12 }, dropoff: COMMUNITY_1 })
      .expect(400);
    const stop = { latitude: 5.6, longitude: -0.1 };
    await customer.as
      .post('/quotes')
      .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1, stops: [stop, stop, stop, stop] })
      .expect(400);
    await customer.as
      .post('/quotes')
      .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1, helpers: 5 })
      .expect(400);
    const driver = await phoneSignIn(ctx, IP, 'driver');
    // A driver's token is not a customer's (the guard answers as for no sign-in).
    await driver.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 }).expect(401);
    await caller(ctx.http, IP)
      .post('/quotes')
      .send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 })
      .expect(401);
  });

  it('finds places by name and names a pin', async () => {
    const found = await customer.as.get('/places/search?q=market&lat=5.67&lng=-0.02').expect(200);
    expect((found.body as { title: string }[])[0]).toMatchObject({
      title: 'Community 1 Market',
      kind: 'search',
    });
    expect((await customer.as.get('/places/search?q=m').expect(200)).body).toEqual([]);
    const pin = await customer.as.get('/places/reverse?lat=5.6362&lng=0.0109').expect(200);
    expect(pin.body).toMatchObject({ title: 'Tema Harbour, Gate 2', coord: { latitude: 5.6362 } });
    const nowhere = await customer.as.get('/places/reverse?lat=8.5&lng=-1.5').expect(200);
    expect(nowhere.body).toMatchObject({ title: 'Pinned spot' });
  });
});
