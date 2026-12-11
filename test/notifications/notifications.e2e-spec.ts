import { randomBytes, randomUUID } from 'node:crypto';
import { DeliveryService } from '../../src/notifications/delivery.service.js';
import { newLoad } from '../../src/notifications/notification.rules.js';
import { NotificationsService } from '../../src/notifications/notifications.service.js';
import { FAILING_TEST_TOKEN, INVALID_TEST_TOKEN } from '../../src/notifications/push.js';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';

let ipCount = 0;
const nextIp = () => `10.9.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const tag = () => randomBytes(4).toString('hex');
const token = (prefix = 'tok-') => `${prefix}${tag()}${tag()}`;

/** Notifications (Phase 5 step 2, D-056): the list, push tokens, sending and staff messages. */
describe('notifications (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let delivery: DeliveryService;
  let staff: Awaited<ReturnType<typeof staffSignIn>>;
  let viewer: Awaited<ReturnType<typeof staffSignIn>>;

  beforeAll(async () => {
    ctx = await createTestApp();
    delivery = ctx.app.get(DeliveryService);
    staff = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        name: 'Efua Messages',
        permissions: ['messages.view', 'messages.send'],
      }),
    );
    viewer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['messages.view'] }),
    );
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const send = (body: object) => staff.post('/admin/messages').send(body);
  const toOne = (to: string, channel: 'app' | 'sms' | 'both', title = `Hello ${tag()}`) =>
    send({ audience: 'one', to, channel, title, body: 'Roads are clear today.', expectedCount: 1 });

  /**
   * Sends what is due and waits until the message's deliveries are done (each test file runs
   * its own copy of the API, and any copy may send them).
   */
  async function settle(messageId: string, minAttempts = 1) {
    for (let i = 0; i < 60; i += 1) {
      await delivery.run();
      const rows = await ctx.prisma.notificationDelivery.findMany({
        where: { notification: { messageId } },
      });
      if (
        rows.length &&
        rows.every(
          (r) =>
            r.status === 'sent' ||
            r.status === 'skipped' ||
            r.status === 'failed' ||
            (r.status === 'queued' && r.attempts >= minAttempts),
        )
      )
        return rows;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('deliveries did not finish');
  }

  const saveToken = (u: SignedInUser, app: 'drivers' | 'customers', t: string) =>
    u.as.put(`/${app}/me/push-token`).send({ token: t, platform: 'android' }).expect(200);

  it('pushes to phones signed in now, and keeps the news in the list', async () => {
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    const t = token();
    expect((await saveToken(d, 'drivers', t)).body).toEqual({ ok: true });
    await d.as
      .put('/drivers/me/push-token')
      .send({ token: 'short', platform: 'android' })
      .expect(400);

    const sent = await toOne(d.userId, 'app', 'Fuel prices').expect(201);
    expect(sent.body).toMatchObject({
      audience: 'one',
      audienceLabel: 'Driver',
      channel: 'app',
      title: 'Fuel prices',
      count: 1,
      by: 'Efua Messages',
    });
    const [push] = await settle(sent.body.id as string);
    expect(push).toMatchObject({ channel: 'push', status: 'sent', attempts: 1 });

    const list = (await d.as.get('/drivers/me/notifications').expect(200)).body;
    expect(list).toEqual([
      {
        id: expect.any(String),
        icon: 'mega',
        title: 'Fuel prices',
        body: 'Roads are clear today.',
        at: expect.any(String),
        read: false,
        link: null,
      },
    ]);

    // "Stop push on this phone", then signing out: the news is kept, nothing is pushed.
    await d.as.delete('/drivers/me/push-token').expect(200, { ok: true });
    expect(await ctx.prisma.pushToken.count({ where: { token: t } })).toBe(0);
    await saveToken(d, 'drivers', t);
    await d.as.post('/auth/logout').expect(200);
    const again = await toOne(d.userId, 'app').expect(201);
    const [none] = await settle(again.body.id as string);
    expect(none).toMatchObject({ status: 'skipped', lastError: 'no_device' });
  });

  it('keeps read and unread: opening the list or tapping an alert reads it (D-084)', async () => {
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    const other = await phoneSignIn(ctx, nextIp(), 'driver');
    const ids: string[] = [];
    for (const title of ['One', 'Two', 'Three']) {
      const sent = await toOne(d.userId, 'app', title).expect(201);
      await settle(sent.body.id as string);
    }
    await settle((await toOne(other.userId, 'app', 'Theirs').expect(201)).body.id as string);
    const list = async (u: SignedInUser) =>
      (await u.as.get('/drivers/me/notifications').expect(200)).body as {
        id: string;
        title: string;
        read: boolean;
      }[];
    const before = await list(d);
    expect(before.map((n) => [n.title, n.read])).toEqual([
      ['Three', false],
      ['Two', false],
      ['One', false],
    ]);
    ids.push(...before.map((n) => n.id));

    // Tapping an alert reads that one; naming one reads only it.
    await d.as.post(`/drivers/me/notifications/${ids[0]}/opened`).expect(200);
    await d.as
      .post('/drivers/me/notifications/read')
      .send({ ids: [ids[1]] })
      .expect(200);
    expect((await list(d)).map((n) => n.read)).toEqual([true, true, false]);
    await d.as
      .post('/drivers/me/notifications/read')
      .send({ ids: ['nope'] })
      .expect(400);

    // Opening the list reads the rest, and never someone else's.
    await d.as.post('/drivers/me/notifications/read').send({}).expect(200, { ok: true });
    expect((await list(d)).every((n) => n.read)).toBe(true);
    expect((await list(other)).map((n) => n.read)).toEqual([false]);
    // Another person's id is left alone too.
    await other.as
      .post('/drivers/me/notifications/read')
      .send({ ids: [ids[2]] })
      .expect(200);
    expect((await list(other)).map((n) => n.read)).toEqual([false]);
  });

  it('follows the switches in Settings; the list still shows the news', async () => {
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    await saveToken(c, 'customers', token());
    await ctx.prisma.customerProfile.update({
      where: { userId: c.userId },
      data: { general: false, textMessages: false },
    });
    const both = await toOne(c.userId, 'both', 'Holiday hours').expect(201);
    const rows = await settle(both.body.id as string);
    expect(rows.map((r) => [r.channel, r.status, r.lastError]).sort()).toEqual([
      ['push', 'skipped', 'turned_off'],
      ['sms', 'skipped', 'turned_off'],
    ]);
    const list = (await c.as.get('/customers/me/notifications').expect(200)).body;
    expect(list).toEqual([
      {
        id: expect.any(String),
        title: 'Holiday hours',
        subtitle: 'Roads are clear today.',
        icon: 'mega',
        at: expect.any(String),
        read: false,
      },
    ]);

    // A text only: sent when allowed, and not an app notification.
    await ctx.prisma.customerProfile.update({
      where: { userId: c.userId },
      data: { textMessages: true },
    });
    const text = await toOne(c.userId, 'sms', 'Text only').expect(201);
    const [sms] = await settle(text.body.id as string);
    expect(sms).toMatchObject({ channel: 'sms', status: 'sent' });
    const after = (await c.as.get('/customers/me/notifications').expect(200)).body as {
      title: string;
    }[];
    expect(after.map((n) => n.title)).toEqual(['Holiday hours']);
  });

  it('tries again later, then gives up; forgets a phone that removed the app', async () => {
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    await saveToken(d, 'drivers', token(FAILING_TEST_TOKEN));
    const before = Date.now();
    const sent = await toOne(d.userId, 'app').expect(201);
    const [first] = await settle(sent.body.id as string);
    expect(first).toMatchObject({
      status: 'queued',
      attempts: 1,
      lastError: 'provider unavailable',
    });
    expect(first.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + 29_000);

    await ctx.prisma.notificationDelivery.update({
      where: { id: first.id },
      data: { attempts: 4, nextAttemptAt: new Date() },
    });
    const [last] = await settle(sent.body.id as string, 5);
    expect(last).toMatchObject({ status: 'failed', attempts: 5 });

    const e = await phoneSignIn(ctx, nextIp(), 'driver');
    const gone = token(INVALID_TEST_TOKEN);
    await saveToken(e, 'drivers', gone);
    const other = await toOne(e.userId, 'app').expect(201);
    const [skipped] = await settle(other.body.id as string);
    expect(skipped).toMatchObject({ status: 'skipped', lastError: 'no_device' });
    expect(await ctx.prisma.pushToken.count({ where: { token: gone } })).toBe(0);
  });

  it('never sends a load offer late', async () => {
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    await saveToken(d, 'drivers', token());
    const id = await ctx.app.get(NotificationsService).notify(ctx.prisma, {
      userId: d.userId,
      app: 'driver',
      draft: newLoad({ pickup: 'Kaneshie', dropoff: 'Tema' }),
      dedupeKey: `offer:${randomUUID()}`,
      expiresAt: new Date(Date.now() - 1000),
    });
    for (let i = 0; i < 60; i += 1) {
      await delivery.run();
      const row = await ctx.prisma.notificationDelivery.findFirstOrThrow({
        where: { notificationId: id! },
      });
      if (row.status !== 'queued' && row.status !== 'sending') {
        expect(row).toMatchObject({ status: 'skipped', lastError: 'expired' });
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('delivery did not finish');
  });

  it('lets staff count who a message reaches, check it, and records who sent it', async () => {
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    // Enough customers that "all customers" is more than anyone expects.
    for (let i = 0; i < 6; i += 1) await phoneSignIn(ctx, nextIp(), 'customer');

    const counts = (
      await viewer.get('/admin/messages/recipients').query({ to: d.userId }).expect(200)
    ).body;
    expect(counts).toMatchObject({
      drivers_online: expect.any(Number),
      all_drivers: expect.any(Number),
      one: { id: d.userId, name: 'Driver', role: 'driver' },
    });
    expect(counts.all_customers).toBeGreaterThanOrEqual(7);
    expect(
      (await viewer.get('/admin/messages/recipients').query({ to: c.userId }).expect(200)).body.one,
    ).toEqual({ id: c.userId, name: 'Customer', role: 'customer' });
    await viewer.get('/admin/messages/recipients').query({ to: randomUUID() }).expect(404);

    await viewer
      .post('/admin/messages')
      .send({
        audience: 'one',
        to: d.userId,
        channel: 'app',
        title: 'x',
        body: 'y',
        expectedCount: 1,
      })
      .expect(403);
    const base = { audience: 'one', to: d.userId, channel: 'app', expectedCount: 1 };
    expect((await send({ ...base, title: 'x'.repeat(51), body: 'y' }).expect(422)).body).toEqual({
      code: 'INVALID',
      field: 'title',
    });
    expect((await send({ ...base, title: 'Hi', body: '   ' }).expect(422)).body).toEqual({
      code: 'INVALID',
      field: 'body',
    });
    await send({ ...base, to: randomUUID(), title: 'Hi', body: 'y' }).expect(404);
    const changed = await send({
      audience: 'all_customers',
      channel: 'app',
      title: 'Hi',
      body: 'y',
      expectedCount: 0,
    }).expect(409);
    expect(changed.body).toMatchObject({ code: 'COUNT_CHANGED', count: expect.any(Number) });
    expect(await ctx.prisma.staffMessage.count({ where: { title: 'Hi' } })).toBe(0);

    const sent = await toOne(d.userId, 'both', 'Meeting on Friday').expect(201);
    const list = (await viewer.get('/admin/messages').expect(200)).body as { id: string }[];
    expect(list[0]).toMatchObject({
      id: sent.body.id,
      channel: 'both',
      title: 'Meeting on Friday',
    });
    const audit = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'message.sent', driverId: d.userId },
    });
    expect(audit).toMatchObject({ category: 'administration' });
    // Drivers always get the texts staff send.
    const rows = await settle(sent.body.id as string);
    expect(rows.find((r) => r.channel === 'sms')).toMatchObject({ status: 'sent' });
  });
});
