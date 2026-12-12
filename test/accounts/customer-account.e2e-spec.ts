import { createTestApp } from '../setup/app.js';
import { phoneSignIn, type SignedInUser } from '../setup/clients.js';
import { truckTypeId } from '../setup/drivers.js';

const IP = '10.4.1.1';
const place = (over: Record<string, unknown> = {}) => ({
  title: 'Home',
  subtitle: 'Dansoman, Accra',
  coord: { lat: 5.55, lng: -0.26 },
  kind: 'home',
  ...over,
});

/** The customer app's own account (step 4). */
describe('customer account (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let me: SignedInUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    me = await phoneSignIn(ctx, IP, 'customer');
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('only a customer token opens the customer account', async () => {
    const res = await me.as.get('/customers/me').expect(200);
    expect(res.body).toEqual({ id: me.userId, phone: me.phone });
    const driver = await phoneSignIn(ctx, IP, 'driver');
    await driver.as.get('/customers/me').expect(401);
  });

  it('saves the profile; emails are stored in lower case', async () => {
    const res = await me.as
      .post('/customers/me/profile')
      .send({ fullName: ' Ama Owusu ', email: 'Ama@Example.COM', bookingFor: 'personal' })
      .expect(200);
    expect(res.body).toEqual({
      id: me.userId,
      phone: me.phone,
      fullName: 'Ama Owusu',
      email: 'ama@example.com',
      bookingFor: 'personal',
    });
  });

  it('a business booking needs the business name', async () => {
    const bad = await me.as
      .post('/customers/me/profile')
      .send({ fullName: 'Ama Owusu', bookingFor: 'business' })
      .expect(400);
    expect(bad.body.fields[0].path).toBe('businessName');
    const ok = await me.as
      .post('/customers/me/profile')
      .send({ fullName: 'Ama Owusu', bookingFor: 'business', businessName: 'Owusu Auto Parts' })
      .expect(200);
    expect(ok.body.businessName).toBe('Owusu Auto Parts');
  });

  it('settings start as in the app (offers off) and save one field at a time', async () => {
    const start = await me.as.get('/customers/me/settings').expect(200);
    expect(start.body).toEqual({
      tripAlerts: true,
      textMessages: true,
      offers: false,
      general: true,
      sound: true,
      vibration: true,
      emailReceipts: true,
      language: 'en',
      birthdayGreetings: false,
      dateOfBirth: null,
    });
    const res = await me.as
      .patch('/customers/me/settings')
      .send({ offers: true, language: 'tw' })
      .expect(200);
    expect(res.body).toMatchObject({ offers: true, language: 'tw', sound: true });
    await me.as.patch('/customers/me/settings').send({ language: 'xx' }).expect(400);
    await me.as.patch('/customers/me/settings').send({}).expect(400);
    const record = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'customer.settings_changed', customerId: me.userId },
    });
    expect(record?.changes).toEqual(
      expect.arrayContaining([{ field: 'offers', label: 'offers', before: 'Off', after: 'On' }]),
    );
  });

  it('keeps one home: saving another home replaces it', async () => {
    const first = await me.as.put('/customers/me/places').send(place()).expect(200);
    const second = await me.as
      .put('/customers/me/places')
      .send(place({ subtitle: 'Kaneshie, Accra', note: 'Blue gate' }))
      .expect(200);
    expect(second.body.id).toBe(first.body.id);
    const list = await me.as.get('/customers/me/places').expect(200);
    const homes = (list.body as { kind: string }[]).filter((p) => p.kind === 'home');
    expect(homes).toEqual([
      {
        id: first.body.id,
        title: 'Home',
        subtitle: 'Kaneshie, Accra',
        coord: { lat: 5.55, lng: -0.26 },
        kind: 'home',
        note: 'Blue gate',
      },
    ]);
  });

  it('changes a place by id, refuses bad coordinates, and deletes only its own places', async () => {
    const shop = await me.as
      .put('/customers/me/places')
      .send(place({ id: 'new-1', title: 'Shop', kind: 'shop' }))
      .expect(200);
    const renamed = await me.as
      .put('/customers/me/places')
      .send(place({ id: shop.body.id, title: 'Main shop', kind: 'shop' }))
      .expect(200);
    expect(renamed.body).toMatchObject({ id: shop.body.id, title: 'Main shop' });
    await me.as
      .put('/customers/me/places')
      .send(place({ coord: { lat: 95, lng: 0 } }))
      .expect(400);

    const other = await phoneSignIn(ctx, IP, 'customer');
    await other.as.delete(`/customers/me/places/${shop.body.id}`).expect(404);
    // Someone else's id makes a new place for the other person; it never changes this one.
    const theirs = await other.as
      .put('/customers/me/places')
      .send(place({ id: shop.body.id, title: 'Not yours', kind: 'shop' }))
      .expect(200);
    expect(theirs.body.id).not.toBe(shop.body.id);
    await me.as.delete(`/customers/me/places/${shop.body.id}`).expect(200);
    await me.as.delete(`/customers/me/places/${shop.body.id}`).expect(404);
  });

  it('saves and lists more than one warehouse, each its own place', async () => {
    const c = await phoneSignIn(ctx, IP, 'customer');
    const tema = await c.as
      .put('/customers/me/places')
      .send(place({ title: 'Tema warehouse', subtitle: 'Community 1, Tema', kind: 'warehouse' }))
      .expect(200);
    expect(tema.body).toMatchObject({ title: 'Tema warehouse', kind: 'warehouse' });
    const kasoa = await c.as
      .put('/customers/me/places')
      .send(place({ title: 'Kasoa store', kind: 'warehouse', coord: { lat: 5.53, lng: -0.42 } }))
      .expect(200);
    expect(kasoa.body.id).not.toBe(tema.body.id);
    const list = (await c.as.get('/customers/me/places').expect(200)).body as {
      id: string;
      kind: string;
    }[];
    expect(list.filter((p) => p.kind === 'warehouse').map((p) => p.id)).toEqual(
      expect.arrayContaining([tema.body.id, kasoa.body.id]),
    );
    expect(list.filter((p) => p.kind === 'warehouse')).toHaveLength(2);
    await c.as
      .put('/customers/me/places')
      .send(place({ title: 'Barn', kind: 'barn' }))
      .expect(400);
  });

  it('keeps at most 20 places', async () => {
    const c = await phoneSignIn(ctx, IP, 'customer');
    for (let i = 0; i < 20; i++) {
      await c.as
        .put('/customers/me/places')
        .send(place({ title: `Site ${i}`, kind: 'saved' }))
        .expect(200);
    }
    const res = await c.as
      .put('/customers/me/places')
      .send(place({ title: 'One more', kind: 'saved' }))
      .expect(409);
    expect(res.body).toEqual({ code: 'TOO_MANY_PLACES', most: 20 });
  });

  it('offers recent pickups and drop-offs, newest first, leaving out saved places', async () => {
    const c = await phoneSignIn(ctx, IP, 'customer');
    await c.as.put('/customers/me/places').send(place()).expect(200);
    const typeId = await truckTypeId(ctx);
    // The customer account was made 30 minutes ago.
    await ctx.prisma.customerProfile.update({
      where: { userId: c.userId },
      data: { createdAt: new Date(Date.now() - 30 * 60_000) },
    });
    let n = 0;
    const trip = async (
      stops: { title: string; lat: number; lng: number; note?: string }[],
      minutesAgo = 10 - n - 1,
    ) => {
      n += 1;
      await ctx.prisma.booking.create({
        data: {
          customerId: c.userId,
          truckTypeId: typeId,
          status: 'no_driver_found',
          goodsKind: 'furniture',
          weight: 'under_1t',
          helpers: 0,
          distanceM: 5_000,
          durationS: 900,
          estimate: true,
          baseFareP: 10_000,
          distanceFareP: 5_000,
          helpersFareP: 0,
          subtotalP: 15_000,
          totalP: 15_000,
          feeBasisPoints: 1500,
          idempotencyKey: `recent_${c.userId.slice(0, 8)}_${n}`,
          requestHash: 'test',
          createdAt: new Date(Date.now() - minutesAgo * 60_000),
          stops: {
            create: stops.map((s, seq) => ({
              seq,
              kind: seq === 0 ? 'pickup' : seq === stops.length - 1 ? 'dropoff' : 'stop',
              title: s.title,
              subtitle: `${s.title}, Accra`,
              note: s.note ?? '',
              lat: s.lat,
              lng: s.lng,
            })),
          },
        },
      });
    };
    // Before this customer account (one deleted and made again): never offered.
    await trip(
      [
        { title: 'Old pickup', lat: 6.0, lng: -0.5 },
        { title: 'Old drop-off', lat: 6.1, lng: -0.6 },
      ],
      120,
    );
    // Older trip: from home (saved) to Kasoa.
    await trip([
      { title: 'Dansoman', lat: 5.55, lng: -0.26 },
      { title: 'Kasoa', lat: 5.53, lng: -0.42 },
    ]);
    // Newer trip: from Abossey Okai to Tema, with directions at Tema.
    await trip([
      { title: 'Abossey Okai', lat: 5.5568, lng: -0.2253 },
      { title: 'Tema', lat: 5.67, lng: -0.0166, note: 'Gate 2' },
    ]);

    const res = await c.as.get('/customers/me/places/recent').expect(200);
    expect(res.body).toEqual([
      {
        id: expect.any(String),
        title: 'Tema',
        subtitle: 'Tema, Accra',
        coord: { lat: 5.67, lng: -0.0166 },
        kind: 'recent',
        note: 'Gate 2',
      },
      expect.objectContaining({ title: 'Abossey Okai', kind: 'recent' }),
      expect.objectContaining({ title: 'Kasoa', kind: 'recent' }),
    ]);
    // Saved places stay as they were: recent ones are not mixed in.
    const saved = await c.as.get('/customers/me/places').expect(200);
    expect((saved.body as { kind: string }[]).map((p) => p.kind)).toEqual(['home']);
    // Someone else sees none of them.
    const other = await phoneSignIn(ctx, IP, 'customer');
    expect((await other.as.get('/customers/me/places/recent').expect(200)).body).toEqual([]);
  });

  it('records the policy versions agreed to, once each', async () => {
    const documents = ['safety@1.0 — Draft for review', 'conduct@1.0 — Draft for review'];
    await me.as.post('/customers/me/agreements').send({ documents }).expect(200);
    await me.as.post('/customers/me/agreements').send({ documents }).expect(200);
    const rows = await ctx.prisma.policyAcceptance.findMany({ where: { userId: me.userId } });
    expect(rows.map((r) => `${r.policyId}@${r.version}`).sort()).toEqual(documents.sort());
    const bad = await me.as
      .post('/customers/me/agreements')
      .send({ documents: ['cookies@1'] })
      .expect(422);
    expect(bad.body).toEqual({ code: 'UNKNOWN_POLICY', policyId: 'cookies' });
  });

  it('deleting a customer-only account erases the number and signs out; the number can return', async () => {
    const c = await phoneSignIn(ctx, IP, 'customer');
    await c.as.put('/customers/me/places').send(place()).expect(200);
    await c.as.delete('/customers/me').expect(200);
    await c.as.get('/customers/me').expect(401);
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: c.userId } });
    expect(user.phone).toBeNull();
    expect(user.deletedAt).not.toBeNull();
    await expect(ctx.prisma.customerPlace.count({ where: { customerId: c.userId } })).resolves.toBe(
      0,
    );
    const again = await phoneSignIn(ctx, IP, 'customer', c.phone);
    expect(again.userId).not.toBe(c.userId);
  });

  it('deleting the customer side keeps a driver account on the same number', async () => {
    const c = await phoneSignIn(ctx, IP, 'customer');
    const d = await phoneSignIn(ctx, IP, 'driver', c.phone);
    await c.as.delete('/customers/me').expect(200);
    await c.as.get('/customers/me').expect(401);
    await d.as.get('/drivers/me/profile').expect(200);
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: c.userId } });
    expect(user.phone).toBe(c.phone);
  });
});
