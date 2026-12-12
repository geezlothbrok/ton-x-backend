import { randomBytes } from 'node:crypto';
import { START_WITHIN_S } from '../../src/common/lease.js';
import { DeliveryService } from '../../src/notifications/delivery.service.js';
import { SmsSender } from '../../src/sms/sms.module.js';
import { createTestApp } from '../setup/app.js';
import { phoneSignIn, type SignedInUser } from '../setup/clients.js';

let ipCount = 0;
const nextIp = () => `10.13.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const tag = () => randomBytes(4).toString('hex');
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * D-116: push and texts are sent apart and a few at a time, and a delivery is never sent by
 * two workers. Alone: any running copy of the API may send a queued delivery, and this file
 * slows its own copy's text gateway down.
 */
describe('sending lanes and leases (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let delivery: DeliveryService;
  let sms: SmsSender;
  let customer: SignedInUser;
  let driver: SignedInUser;
  const realNow = Date.now.bind(Date);

  beforeAll(async () => {
    ctx = await createTestApp();
    delivery = ctx.app.get(DeliveryService);
    sms = ctx.app.get(SmsSender);
    customer = await phoneSignIn(ctx, nextIp(), 'customer');
    driver = await phoneSignIn(ctx, nextIp(), 'driver');
    await driver.as
      .put('/drivers/me/push-token')
      .send({ token: `tok-${tag()}${tag()}`, platform: 'android' })
      .expect(200);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await ctx.prisma.notification.deleteMany({
      where: { userId: { in: [customer.userId, driver.userId] } },
    });
    await ctx.app.close();
  });

  /** Saves `count` news items for the customer, each to go out by text only. */
  async function texts(count: number) {
    const run = tag();
    const bodies = Array.from({ length: count }, (_, i) => `Lane test ${run} ${i}`);
    for (const body of bodies) {
      await ctx.prisma.notification.create({
        data: {
          userId: customer.userId,
          app: 'customer',
          kind: 'trip_accepted',
          topic: 'trip',
          title: 'Lane test',
          body,
          icon: 'truck',
          deliveries: { create: { channel: 'sms' } },
        },
      });
    }
    return bodies;
  }

  /** The text gateway, slowed down for this file's texts only; others go through as usual. */
  function slowGateway(
    bodies: string[],
    during: (text: string) => Promise<void> = () => pause(800),
  ) {
    const send = sms.send.bind(sms);
    let running = 0;
    const seen = { most: 0, sent: [] as string[] };
    vi.spyOn(sms, 'send').mockImplementation(async (to, text) => {
      if (!bodies.includes(text)) return send(to, text);
      running += 1;
      seen.most = Math.max(seen.most, running);
      try {
        await during(text);
      } finally {
        running -= 1;
      }
      seen.sent.push(text);
    });
    return seen;
  }

  const rowsOf = (bodies: string[]) =>
    ctx.prisma.notificationDelivery.findMany({ where: { notification: { body: { in: bodies } } } });

  it('sends pushes while a slow text gateway is still busy, and texts a few at a time', async () => {
    const bodies = await texts(8);
    const seen = slowGateway(bodies);
    const push = await ctx.prisma.notification.create({
      data: {
        userId: driver.userId,
        app: 'driver',
        kind: 'trip_accepted',
        topic: 'trip',
        title: 'Lane test push',
        body: `Lane test push ${tag()}`,
        icon: 'truck',
        deliveries: { create: { channel: 'push' } },
      },
    });

    const running = delivery.run();
    let pushedWhileTexting = false;
    for (let i = 0; i < 40 && !pushedWhileTexting; i += 1) {
      const p = await ctx.prisma.notificationDelivery.findFirstOrThrow({
        where: { notificationId: push.id },
      });
      if (p.status === 'sent') pushedWhileTexting = seen.sent.length < bodies.length;
      else await pause(50);
    }
    await running;
    for (let i = 0; i < 40 && seen.sent.length < bodies.length; i += 1) {
      await delivery.run();
      await pause(100);
    }

    expect(pushedWhileTexting).toBe(true);
    expect(seen.most).toBeGreaterThan(1);
    expect(seen.most).toBeLessThanOrEqual(4);
    // Each text went out once.
    expect([...seen.sent].sort()).toEqual([...bodies].sort());
    expect((await rowsOf(bodies)).map((r) => [r.status, r.attempts])).toEqual(
      bodies.map(() => ['sent', 1]),
    );
  });

  it('never starts a text without enough of its lease left, and gives it back instead', async () => {
    const bodies = await texts(8);
    let offset = 0;
    let jumped = false;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    const leftAtSend: number[] = [];
    const seen = slowGateway(bodies, async (text) => {
      const row = await ctx.prisma.notificationDelivery.findFirstOrThrow({
        where: { notification: { body: text } },
      });
      leftAtSend.push(row.lockedUntil!.getTime() - Date.now());
      // While the first texts are out, 80 seconds pass (as if the gateway hung): what was
      // claimed with them has only 40 seconds of its 2-minute lease left when they end.
      if (!jumped) {
        jumped = true;
        await pause(300);
        offset = 80_000;
      }
      await pause(400);
    });

    for (let i = 0; i < 40 && seen.sent.length < bodies.length; i += 1) {
      await delivery.run();
      await pause(100);
    }

    expect(leftAtSend.length).toBe(bodies.length);
    expect(Math.min(...leftAtSend)).toBeGreaterThanOrEqual(START_WITHIN_S * 1000);
    // Some were given back and sent on a later run, still once each, and given back
    // without counting a try.
    expect(new Set(seen.sent).size).toBe(bodies.length);
    expect((await rowsOf(bodies)).map((r) => [r.status, r.attempts])).toEqual(
      bodies.map(() => ['sent', 1]),
    );
  });

  it('does not save a result over another worker that took the delivery over', async () => {
    const [body] = await texts(1);
    const theirs = new Date(realNow() + 999_000);
    const seen = slowGateway([body], async () => {
      // Another worker takes it over while this one is still sending.
      await ctx.prisma.notificationDelivery.updateMany({
        where: { notification: { body } },
        data: { lockedUntil: theirs },
      });
    });

    for (let i = 0; i < 20 && !seen.sent.length; i += 1) {
      await delivery.run();
      await pause(100);
    }
    await delivery.run();

    expect(seen.sent).toEqual([body]);
    const [row] = await rowsOf([body]);
    expect(row).toMatchObject({ status: 'sending', attempts: 1, lockedUntil: theirs });
  });
});
