import { randomBytes } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';

let ipCount = 0;
const nextIp = () => `10.30.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const key = () => `k_${randomBytes(9).toString('base64url')}`;

type Staff = Awaited<ReturnType<typeof staffSignIn>>;
type ChatMessage = { id: string; from: 'support' | 'me'; text: string; at: string };
type Row = {
  id: string;
  reference: number;
  from: { id: string; name: string; role: string };
  about: string;
  tripId?: string;
  status: 'open' | 'waiting' | 'closed';
  urgent: boolean;
  lastStaff?: string;
};
type Detail = Row & {
  messages: { id: string; from: 'person' | 'staff'; staff?: string; text: string }[];
  phone: string;
  trip?: { id: string; route: string; date: string };
  closed?: { by: string; at: string };
};
type List = {
  rows: Row[];
  total: number;
  counts: { open: number; waiting: number; closed: number };
};

/** Support chat in the apps and the admin Support desk (D-038). */
describe('support chat (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let desk: Staff;
  let deskId: string;
  let reader: Staff;
  let nobody: Staff;

  beforeAll(async () => {
    ctx = await createTestApp();
    const esi = await createStaff(ctx, {
      name: 'Esi Nyarko',
      role: 'support',
      permissions: ['support.view', 'support.change'],
    });
    deskId = esi.id;
    desk = await staffSignIn(ctx, nextIp(), esi);
    reader = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { name: 'Dan Dispatcher', permissions: ['support.view'] }),
    );
    nobody = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['messages.view'] }),
    );
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function customer(fullName: string, phone?: string) {
    const c = await phoneSignIn(ctx, nextIp(), 'customer', phone);
    await ctx.prisma.customerProfile.update({ where: { userId: c.userId }, data: { fullName } });
    return c;
  }

  const chat = async (who: SignedInUser) =>
    (await who.as.get('/support/chat').expect(200)).body as ChatMessage[];
  const send = async (who: SignedInUser, text: string) =>
    (await who.as.post('/support/chat').send({ text }).expect(201)).body as ChatMessage;
  const requestOf = (who: SignedInUser, role: 'customer' | 'driver') =>
    ctx.prisma.supportRequest.findUniqueOrThrow({
      where: { userId_role: { userId: who.userId, role } },
    });
  const detail = async (as: Staff, id: string | number) =>
    (await as.get(`/admin/support/${id}`).expect(200)).body as Detail;

  it('a person sends messages and reads their own chat', async () => {
    const ama = await customer('Ama Owusu');
    const empty = await chat(ama);
    expect(empty).toEqual([
      {
        id: 'welcome',
        from: 'support',
        text: 'Hello, this is TON X support. How can we help you today?',
        at: expect.any(String),
      },
    ]);

    const sent = await send(ama, '  How do I get a receipt for my trip?  ');
    expect(sent).toMatchObject({ from: 'me', text: 'How do I get a receipt for my trip?' });
    await send(ama, 'I need it for work.');
    const mine = await chat(ama);
    expect(mine.map((m) => [m.from, m.text])).toEqual([
      ['support', 'Hello, this is TON X support. How can we help you today?'],
      ['me', 'How do I get a receipt for my trip?'],
      ['me', 'I need it for work.'],
    ]);

    // One request, Open, about the first message; not about a trip.
    const r = await requestOf(ama, 'customer');
    expect(r).toMatchObject({
      status: 'open',
      about: 'How do I get a receipt for my trip?',
      bookingId: null,
    });
    expect(r.reference).toBeGreaterThanOrEqual(2001);

    await ama.as
      .post('/support/chat')
      .send({ text: '   ' })
      .expect(422)
      .expect((res) => expect(res.body.code).toBe('TEXT_NEEDED'));
    await ama.as
      .post('/support/chat')
      .send({ text: 'x'.repeat(1001) })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('INVALID'));
  });

  it('keeps each person’s chat to themselves, and each app to its own thread', async () => {
    const yaa = await customer('Yaa Asantewaa');
    await send(yaa, 'Can I book for tomorrow at 6?');
    const kofi = await customer('Kofi Boateng');
    expect(await chat(kofi)).toHaveLength(1);

    // The same phone in the driver app is another thread.
    const yaaDriver = await phoneSignIn(ctx, nextIp(), 'driver', yaa.phone);
    expect(yaaDriver.userId).toBe(yaa.userId);
    expect(await chat(yaaDriver)).toHaveLength(1);
    await send(yaaDriver, 'My fees page shows the wrong amount.');
    expect((await chat(yaa)).map((m) => m.text)).not.toContain(
      'My fees page shows the wrong amount.',
    );
    const asDriver = await requestOf(yaaDriver, 'driver');
    const asCustomer = await requestOf(yaa, 'customer');
    expect(asDriver.id).not.toBe(asCustomer.id);

    // The desk tells them apart by app.
    const drivers = (
      await desk.get(`/admin/support?from=driver&q=${asDriver.reference}`).expect(200)
    ).body as List;
    expect(drivers.rows.map((r) => r.id)).toEqual([asDriver.id]);
    expect(drivers.rows[0].from).toEqual({ id: yaa.userId, name: 'Driver', role: 'driver' });
    const customers = (
      await desk.get(`/admin/support?from=customer&q=${asDriver.reference}`).expect(200)
    ).body as List;
    expect(customers.rows).toEqual([]);
  });

  it('the desk lists, searches and opens requests', async () => {
    const kwesi = await customer(`Kwesi Test ${randomBytes(2).toString('hex')}`);
    await send(kwesi, 'Can we get one invoice at the end of each month?');
    const r = await requestOf(kwesi, 'customer');

    const list = (await desk.get(`/admin/support?status=open&q=${r.reference}`).expect(200))
      .body as List;
    expect(list.total).toBe(1);
    expect(list.rows[0]).toEqual({
      id: r.id,
      reference: r.reference,
      from: { id: kwesi.userId, name: expect.stringMatching(/^Kwesi Test/), role: 'customer' },
      about: 'Can we get one invoice at the end of each month?',
      createdAt: expect.any(String),
      lastAt: expect.any(String),
      status: 'open',
      urgent: false,
    });
    expect(list.counts.open).toBeGreaterThanOrEqual(1);

    // By name and by words; not among the waiting ones.
    const name = list.rows[0].from.name;
    const byName = (await desk.get(`/admin/support?q=${encodeURIComponent(name)}`).expect(200))
      .body as List;
    expect(byName.rows.map((x) => x.id)).toEqual([r.id]);
    const waiting = (await desk.get(`/admin/support?status=waiting&q=${r.reference}`).expect(200))
      .body as List;
    expect(waiting.rows).toEqual([]);

    // One request, by id or by number, with the masked phone.
    const one = await detail(desk, r.reference);
    expect(one).toMatchObject({
      id: r.id,
      status: 'open',
      phone: expect.stringMatching(/^0\d\d \*\*\* \d{4}$/),
      messages: [{ from: 'person', text: 'Can we get one invoice at the end of each month?' }],
    });
    expect(one.trip).toBeUndefined();
    expect(one.closed).toBeUndefined();
    expect((await detail(desk, r.id)).reference).toBe(r.reference);
    await desk.get('/admin/support/999999999').expect(404, { code: 'NOT_FOUND' });
    await desk.get('/admin/support/not-a-request').expect(404, { code: 'NOT_FOUND' });

    // Paging.
    const page = (await desk.get('/admin/support?status=open&limit=1').expect(200)).body as List;
    expect(page.rows.length).toBeLessThanOrEqual(1);
  });

  it('a reply reaches the chat with a notification, and is in the audit log', async () => {
    const abena = await customer('Abena Mensah');
    await send(abena, 'I was charged twice for my last trip.');
    const r = await requestOf(abena, 'customer');

    const replied = (
      await desk
        .post(`/admin/support/${r.id}/messages`)
        .send({ text: ' Sorry about that. We are checking it now. ' })
        .expect(200)
    ).body as Detail;
    expect(replied).toMatchObject({
      status: 'waiting',
      lastStaff: 'Esi Nyarko',
      messages: [
        { from: 'person', text: 'I was charged twice for my last trip.' },
        { from: 'staff', staff: 'Esi Nyarko', text: 'Sorry about that. We are checking it now.' },
      ],
    });
    const staffMessage = replied.messages[1];

    const mine = await chat(abena);
    expect(mine.at(-1)).toMatchObject({
      id: staffMessage.id,
      from: 'support',
      text: 'Sorry about that. We are checking it now.',
    });

    const told = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: abena.userId, kind: 'support_reply' },
      include: { deliveries: true },
    });
    expect(told).toMatchObject({
      app: 'customer',
      topic: 'essential',
      title: 'TON X support replied',
      body: 'Sorry about that. We are checking it now.',
      link: { pathname: '/help/chat' },
      dedupeKey: `support:${staffMessage.id}`,
    });
    expect(told.deliveries.map((d) => d.channel)).toEqual(['push']);
    // Shown in the app's notification list too.
    const listed = (await abena.as.get('/customers/me/notifications').expect(200)).body as {
      title: string;
    }[];
    expect(listed.map((n) => n.title)).toContain('TON X support replied');

    const record = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'support.replied', resourceId: String(r.reference) },
    });
    expect(record).toMatchObject({
      category: 'support',
      resourceType: 'support-request',
      actorId: deskId,
      customerId: abena.userId,
    });
    // The message itself stays in the request, not in the log.
    expect(JSON.stringify({ ...record, seq: null })).not.toContain('checking it now');

    // An empty reply is refused; a reply to a driver opens the driver app's chat.
    await desk
      .post(`/admin/support/${r.id}/messages`)
      .send({ text: '  ' })
      .expect(422, { code: 'TEXT_NEEDED' });
    const driver = await phoneSignIn(ctx, nextIp(), 'driver');
    await send(driver, 'Please call me.');
    const dr = await requestOf(driver, 'driver');
    await desk
      .post(`/admin/support/${dr.reference}/messages`)
      .send({ text: 'We will call you in a few minutes.' })
      .expect(200);
    const toDriver = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: driver.userId, app: 'driver', kind: 'support_reply' },
    });
    expect(toDriver.link).toEqual({ pathname: '/support/chat' });
    const driverList = (await driver.as.get('/drivers/me/notifications').expect(200)).body as {
      link: string | null;
    }[];
    expect(driverList.map((n) => n.link)).toContain('/support/chat');

    // The person writing again makes it Open.
    await send(abena, 'Thank you.');
    expect((await detail(desk, r.id)).status).toBe('open');
  });

  it('closes, reopens on a new message, and reopens by staff', async () => {
    const efua = await customer('Efua Sam');
    await send(efua, 'The app keeps logging me out.');
    const r = await requestOf(efua, 'customer');

    const closed = (
      await desk.post(`/admin/support/${r.id}/status`).send({ to: 'closed' }).expect(200)
    ).body as Detail;
    expect(closed).toMatchObject({ status: 'closed', closed: { by: 'Esi Nyarko' } });
    await desk
      .post(`/admin/support/${r.id}/status`)
      .send({ to: 'closed' })
      .expect(409, { code: 'ALREADY' });
    await desk
      .post(`/admin/support/${r.id}/messages`)
      .send({ text: 'Hello?' })
      .expect(409, { code: 'CLOSED' });
    const closeRecord = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'support.closed', resourceId: String(r.reference) },
    });
    expect(closeRecord.changes).toEqual([
      { field: 'status', label: 'Status', before: 'Open', after: 'Closed' },
    ]);

    // The person can still write: the same request opens again, about the new message.
    await send(efua, 'It happened again today.');
    const reopened = await detail(desk, r.id);
    expect(reopened).toMatchObject({
      id: r.id,
      reference: r.reference,
      status: 'open',
      about: 'It happened again today.',
    });
    expect(reopened.closed).toBeUndefined();
    expect(reopened.messages).toHaveLength(2);
    expect((await chat(efua)).map((m) => m.text)).toEqual([
      'Hello, this is TON X support. How can we help you today?',
      'The app keeps logging me out.',
      'It happened again today.',
    ]);

    // Staff close and reopen it themselves.
    await desk.post(`/admin/support/${r.id}/status`).send({ to: 'closed' }).expect(200);
    const back = (await desk.post(`/admin/support/${r.id}/status`).send({ to: 'open' }).expect(200))
      .body as Detail;
    expect(back.status).toBe('open');
    await desk
      .post(`/admin/support/${r.id}/status`)
      .send({ to: 'open' })
      .expect(409, { code: 'ALREADY' });
    expect(
      await ctx.prisma.auditEvent.count({
        where: { action: 'support.reopened', resourceId: String(r.reference) },
      }),
    ).toBe(1);
  });

  it('marks urgent, and open requests list urgent ones first', async () => {
    const kojo = await customer('Kojo Antwi');
    await send(kojo, 'Two MoMo messages came for one trip.');
    const r = await requestOf(kojo, 'customer');

    const urgent = (
      await desk.put(`/admin/support/${r.id}/level`).send({ urgent: true }).expect(200)
    ).body as Detail;
    expect(urgent.urgent).toBe(true);
    // Asking again changes nothing and writes nothing.
    await desk.put(`/admin/support/${r.id}/level`).send({ urgent: true }).expect(200);
    expect(
      await ctx.prisma.auditEvent.count({
        where: { action: 'support.level_changed', resourceId: String(r.reference) },
      }),
    ).toBe(1);

    const open = (await desk.get('/admin/support?status=open&limit=200').expect(200)).body as List;
    const firstNormal = open.rows.findIndex((x) => !x.urgent);
    const lastUrgent = open.rows.map((x) => x.urgent).lastIndexOf(true);
    expect(firstNormal === -1 || lastUrgent < firstNormal).toBe(true);
    expect(open.rows.some((x) => x.id === r.id && x.urgent)).toBe(true);
  });

  it('shows staff the trip the person is on', async () => {
    const full = `Test support ${randomBytes(3).toString('hex')}`;
    const type = await ctx.prisma.truckType.create({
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
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    const plate = uniquePlate().replace(/[\s-]/g, '');
    const v = await ctx.prisma.vehicle.create({
      data: {
        truckTypeId: type.id,
        plate,
        activePlate: plate,
        year: 2018,
        colour: 'White',
        maxLoadKg: 1500,
        owner: 'driver',
      },
    });
    const c = await customer('Akua Trip');
    const now = new Date();
    const b = await ctx.prisma.booking.create({
      data: {
        customerId: c.userId,
        truckTypeId: type.id,
        status: 'accepted',
        goodsKind: 'food',
        weight: 'under_1t',
        helpers: 0,
        distanceM: 12_000,
        durationS: 1800,
        estimate: true,
        baseFareP: 10_000,
        distanceFareP: 12_000,
        helpersFareP: 0,
        subtotalP: 22_000,
        totalP: 22_000,
        feeBasisPoints: 1500,
        idempotencyKey: key(),
        requestHash: 'test',
        driverId: d.userId,
        vehicleId: v.id,
        acceptedAt: now,
        pinEnc: ctx.crypto.encrypt(Buffer.from('1234')),
        stops: {
          create: [
            {
              seq: 0,
              kind: 'pickup',
              title: 'Abossey Okai Market',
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

    await send(c, 'Where is my driver?');
    const r = await requestOf(c, 'customer');
    const one = await detail(desk, r.id);
    expect(one).toMatchObject({
      tripId: `TX-${b.number}`,
      trip: { id: `TX-${b.number}`, route: 'Abossey Okai to Tema' },
    });
    // The driver's own chat about the same trip carries it too.
    await send(d, 'The customer is not answering.');
    expect((await detail(desk, (await requestOf(d, 'driver')).id)).tripId).toBe(`TX-${b.number}`);
    const byTrip = (await desk.get(`/admin/support?q=TX-${b.number}`).expect(200)).body as List;
    expect(byTrip.rows.map((x) => x.id)).toContain(r.id);
  });

  it('checks permissions: reading needs support.view, answering support.change', async () => {
    const ato = await customer('Ato Kwame');
    await send(ato, 'Hello support.');
    const r = await requestOf(ato, 'customer');

    // A reader (Dispatcher) reads but does not answer.
    await reader.get('/admin/support').expect(200);
    await reader.get(`/admin/support/${r.id}`).expect(200);
    await reader
      .post(`/admin/support/${r.id}/messages`)
      .send({ text: 'Hi' })
      .expect(403, { code: 'NOT_ALLOWED' });
    await reader
      .post(`/admin/support/${r.id}/status`)
      .send({ to: 'closed' })
      .expect(403, { code: 'NOT_ALLOWED' });
    await reader
      .put(`/admin/support/${r.id}/level`)
      .send({ urgent: true })
      .expect(403, { code: 'NOT_ALLOWED' });
    // Staff without support see nothing.
    await nobody.get('/admin/support').expect(403, { code: 'NOT_ALLOWED' });
    await nobody.get(`/admin/support/${r.id}`).expect(403, { code: 'NOT_ALLOWED' });
    // App sessions do not open the desk, and the chat needs a phone session.
    await ato.as.get('/admin/support').expect(401);
    await desk.get('/support/chat').expect(401);
    expect((await detail(desk, r.id)).messages).toHaveLength(1);
  });

  it('limits how fast a person can send', async () => {
    const fast = await customer('Fast Sender');
    for (let i = 0; i < 10; i++) await send(fast, `Message ${i + 1}`);
    await fast.as
      .post('/support/chat')
      .send({ text: 'One more' })
      .expect(429)
      .expect((res) => expect(res.body.code).toBe('TOO_MANY_REQUESTS'));
  });
});
