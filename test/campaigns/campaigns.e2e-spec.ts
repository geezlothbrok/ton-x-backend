import { randomBytes } from 'node:crypto';
import { CampaignRunner } from '../../src/campaigns/campaign-runner.js';
import { createTestApp } from '../setup/app.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';

let ipCount = 0;
const nextIp = () => `10.24.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const tag = () => randomBytes(3).toString('hex').toUpperCase();
type Calendar = {
  occasions: { id: string; key: string | null }[];
  dates: { occasionId: string; startsOn: string; publicHoliday: boolean }[];
};
type Campaign = { approval: { reasons: { code: string }[] } };
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

/** Campaigns, the occasions calendar and birthday greetings (Spec §24, D-062). */
describe('campaigns (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let runner: CampaignRunner;
  let writer: Awaited<ReturnType<typeof staffSignIn>>;
  let approver: Awaited<ReturnType<typeof staffSignIn>>;
  let viewer: Awaited<ReturnType<typeof staffSignIn>>;
  let nobody: Awaited<ReturnType<typeof staffSignIn>>;
  let promoter: Awaited<ReturnType<typeof staffSignIn>>;

  beforeAll(async () => {
    ctx = await createTestApp();
    runner = ctx.app.get(CampaignRunner);
    const all = [
      'campaigns.view',
      'campaigns.change',
      'campaigns.occasions',
      'campaigns.launch',
      'campaigns.approve',
      'campaigns.export',
    ] as const;
    writer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { name: 'Ama Writer', permissions: all }),
    );
    approver = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { name: 'Kofi Approver', permissions: all }),
    );
    viewer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['campaigns.view'] }),
    );
    nobody = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['messages.view'] }),
    );
    promoter = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['promos.view', 'promos.change'] }),
    );
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const customer = async (switches: { offers?: boolean; textMessages?: boolean } = {}) => {
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    if (Object.keys(switches).length)
      await c.as.patch('/customers/me/settings').send(switches).expect(200);
    return c;
  };

  const draft = (picks: SignedInUser[], extra: object = {}) => ({
    name: `Test ${tag()}`,
    audience: 'selected_customers',
    channel: 'app',
    picks: picks.map((p) => p.userId),
    title: 'Happy holidays',
    body: 'Book a truck for the holidays.',
    startsAt: inHours(1),
    ...extra,
  });

  /** Runs the sweep until the campaign has finished (another copy's worker may help). */
  async function sendAll(id: string) {
    await ctx.prisma.campaign.update({
      where: { id },
      data: { startsAt: new Date(Date.now() - 1000) },
    });
    for (let i = 0; i < 20; i++) {
      await runner.sweep();
      const c = await ctx.prisma.campaign.findUniqueOrThrow({ where: { id } });
      if (c.status === 'done' || c.status === 'paused') return c;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('campaign did not finish');
  }

  it('seeds the Ghana calendar with sure, estimated and announced days', async () => {
    const cal = (await viewer.get('/admin/occasions?year=2026').expect(200)).body as Calendar;
    const day = (key: string) => {
      const o = cal.occasions.find((x) => x.key === key);
      return cal.dates.filter((d) => d.occasionId === o?.id);
    };
    expect(day('independence_day')).toEqual([
      expect.objectContaining({
        startsOn: '2026-03-06',
        confidence: 'confirmed',
        publicHoliday: true,
      }),
    ]);
    expect(day('good_friday')[0]).toMatchObject({
      startsOn: '2026-04-03',
      confidence: 'confirmed',
    });
    expect(day('farmers_day')[0]).toMatchObject({
      startsOn: '2026-12-04',
      confidence: 'confirmed',
    });
    expect(day('eid_al_fitr')[0]).toMatchObject({ confidence: 'estimated' });
    expect(day('homowo')[0]).toMatchObject({
      confidence: 'to_announce',
      window: { from: '2026-08-01', to: '2026-09-30' },
    });
    // Festivals are never public holidays.
    expect(day('homowo')[0].publicHoliday).toBe(false);
    expect(day('akwasidae')).toEqual([]);
    await nobody.get('/admin/occasions').expect(403);
    await viewer.post('/admin/occasions').send({}).expect(403);
  });

  it('counts the audience on the server and leaves out people who turned marketing off', async () => {
    const yes = await customer({ offers: true });
    const noTexts = await customer({ offers: true, textMessages: false });
    const no = await customer();
    const body = {
      audience: 'selected_customers',
      channel: 'app',
      picks: [yes, noTexts, no].map((p) => p.userId),
    };
    expect((await viewer.post('/admin/campaigns/count').send(body).expect(200)).body).toEqual({
      intended: 3,
      eligible: 2,
    });
    expect(
      (
        await viewer
          .post('/admin/campaigns/count')
          .send({ ...body, channel: 'sms' })
          .expect(200)
      ).body,
    ).toEqual({ intended: 3, eligible: 1 });
  });

  it('reaches only people in the chosen regions (Spec §24 E)', async () => {
    const type = await ctx.prisma.truckType.findFirstOrThrow({ where: { hidden: false } });
    /** A booking whose pickup was in this region (any status counts for regions). */
    const pastTrip = (c: SignedInUser, region: string) =>
      ctx.prisma.booking.create({
        data: {
          customerId: c.userId,
          truckTypeId: type.id,
          goodsKind: 'furniture',
          weight: 'one_to_5t',
          helpers: 0,
          distanceM: 12_000,
          durationS: 1_800,
          estimate: true,
          baseFareP: 10_000,
          distanceFareP: 5_000,
          helpersFareP: 0,
          subtotalP: 15_000,
          totalP: 15_000,
          feeBasisPoints: 1_500,
          idempotencyKey: `region-${tag()}`,
          requestHash: tag(),
          status: 'cancelled_by_customer',
          cancelledAt: new Date(),
          pickupRegion: region,
        },
      });
    const kumasi = await customer({ offers: true });
    const accra = await customer({ offers: true });
    const both = await customer({ offers: true });
    const none = await customer({ offers: true });
    await pastTrip(kumasi, 'Ashanti');
    await pastTrip(accra, 'Greater Accra');
    await pastTrip(both, 'Greater Accra');
    await pastTrip(both, 'Ashanti');
    const body = {
      audience: 'selected_customers',
      channel: 'app',
      picks: [kumasi, accra, both, none].map((p) => p.userId),
    };
    type Count = { intended: number; eligible: number };
    const count = async (regions: string[]) => {
      const res = await viewer
        .post('/admin/campaigns/count')
        .send({ ...body, regions })
        .expect(200);
      return res.body as Count;
    };
    expect(await count([])).toEqual({ intended: 4, eligible: 4 });
    expect(await count(['Ashanti'])).toEqual({ intended: 2, eligible: 2 });
    expect(await count(['Ashanti', 'Greater Accra'])).toEqual({ intended: 3, eligible: 3 });
    expect(await count(['Volta'])).toEqual({ intended: 0, eligible: 0 });

    // And the campaign goes only to them.
    const c = (
      await writer
        .post('/admin/campaigns')
        .send(draft([kumasi, accra, both, none], { regions: ['Ashanti'] }))
        .expect(201)
    ).body;
    await writer.post(`/admin/campaigns/${c.id}/submit`).expect(200);
    expect((await sendAll(c.id)).status).toBe('done');
    const given = await ctx.prisma.notification.findMany({ where: { campaignId: c.id } });
    expect(given.map((n) => n.userId).sort()).toEqual([kumasi.userId, both.userId].sort());
  });

  it('sends once to each eligible person, in batches, and never twice on a retry', async () => {
    const a = await customer({ offers: true });
    const b = await customer({ offers: true });
    const off = await customer();
    const c = (
      await writer
        .post('/admin/campaigns')
        .send(draft([a, b, off]))
        .expect(201)
    ).body;
    expect(c.status).toBe('draft');
    await viewer.post(`/admin/campaigns/${c.id}/submit`).expect(403);
    const sub = (await writer.post(`/admin/campaigns/${c.id}/submit`).expect(200)).body;
    expect(sub).toMatchObject({ status: 'scheduled', eligibleCount: 2 });
    // Only a draft can be changed.
    await writer
      .put(`/admin/campaigns/${c.id}`)
      .send(draft([a]))
      .expect(409);

    const done = await sendAll(c.id);
    expect(done.status).toBe('done');
    // Retries and further sweeps add nothing.
    await runner.step(c.id);
    await runner.sweep();
    const given = await ctx.prisma.notification.findMany({ where: { campaignId: c.id } });
    expect(given.map((n) => n.userId).sort()).toEqual([a.userId, b.userId].sort());
    expect(given.every((n) => n.kind === 'campaign' && n.topic === 'promotions')).toBe(true);

    const results = (await viewer.get(`/admin/campaigns/${c.id}/results`).expect(200)).body;
    expect(results).toMatchObject({ given: 2, eligible: 2, opened: 0 });
    expect(
      results.push.sent + results.push.queued + results.push.skipped + results.push.failed,
    ).toBe(2);
    // The customer sees it in the app's list.
    const list = (await a.as.get('/customers/me/notifications').expect(200)).body;
    expect(JSON.stringify(list)).toContain('Happy holidays');

    // Opens (D-075): a tap on the app alert, reported by the app; the first one is kept.
    const mine = given.find((n) => n.userId === a.userId)!;
    await a.as.post(`/customers/me/notifications/${mine.id}/opened`).expect(200, { ok: true });
    const first = await ctx.prisma.notification.findUniqueOrThrow({ where: { id: mine.id } });
    expect(first.openedAt).toBeInstanceOf(Date);
    await a.as.post(`/customers/me/notifications/${mine.id}/opened`).expect(200);
    expect(
      (await ctx.prisma.notification.findUniqueOrThrow({ where: { id: mine.id } })).openedAt,
    ).toEqual(first.openedAt);
    // Someone else's notification, or a made-up id, is "not found" and counts nothing.
    await b.as.post(`/customers/me/notifications/${mine.id}/opened`).expect(404);
    await b.as.post('/customers/me/notifications/not-an-id/opened').expect(404);
    const after = (await viewer.get(`/admin/campaigns/${c.id}/results`).expect(200)).body;
    expect(after.opened).toBe(1);
    expect((await viewer.get(`/admin/campaigns/${c.id}`).expect(200)).body.progress).toMatchObject({
      given: 2,
      opened: 1,
    });

    const csv = await writer.get(`/admin/campaigns/${c.id}/results.csv`).expect(200);
    expect(csv.text).toContain('"People given it","2"');
    expect(csv.text).toContain('"Opened (tapped the app alert)","1"');
    expect(csv.text).not.toMatch(/\+233/);
    await viewer.get(`/admin/campaigns/${c.id}/results.csv`).expect(403);
  });

  it('sends to chosen drivers who turned Promotions on, and counts their opens', async () => {
    const driver = async (fullName: string, opts: { promotions: boolean; approved: boolean }) => {
      const d = await phoneSignIn(ctx, nextIp(), 'driver');
      await ctx.prisma.driverProfile.update({
        where: { userId: d.userId },
        data: {
          fullName,
          promotions: opts.promotions,
          ...(opts.approved && {
            approval: 'approved',
            submittedAt: new Date(),
            approvedAt: new Date(),
          }),
        },
      });
      return d;
    };
    const kwame = await driver('Kwame Mensah', { promotions: true, approved: true });
    const yaw = await driver('Yaw Asante', { promotions: true, approved: true });
    const off = await driver('Kojo Owusu', { promotions: false, approved: true });
    const waiting = await driver('Esi Badu', { promotions: true, approved: false });
    // A customer cannot be chosen for a driver campaign.
    const someCustomer = await customer({ offers: true });
    const body = draft([kwame, yaw, off, waiting], { audience: 'selected_drivers' });

    // Approved drivers only; of them, those with Promotions on.
    expect((await viewer.post('/admin/campaigns/count').send(body).expect(200)).body).toEqual({
      intended: 3,
      eligible: 2,
    });
    await writer
      .post('/admin/campaigns')
      .send(draft([kwame, someCustomer], { audience: 'selected_drivers' }))
      .expect(422);
    await writer
      .post('/admin/campaigns')
      .send({ ...body, picks: [] })
      .expect(422);
    // Promo codes are for customers.
    expect(
      (
        await writer
          .post('/admin/campaigns')
          .send({ ...body, promoCode: 'ANY' })
          .expect(422)
      ).body.code,
    ).toBe('PROMO_FOR_CUSTOMERS');

    const c = (await writer.post('/admin/campaigns').send(body).expect(201)).body as {
      id: string;
      audienceLabel: string;
      picks: { name: string }[];
    };
    expect(c.audienceLabel).toBe('Chosen drivers');
    expect(c.picks.map((p) => p.name).sort()).toEqual([
      'Esi Badu',
      'Kojo Owusu',
      'Kwame Mensah',
      'Yaw Asante',
    ]);
    // Few chosen drivers: no second person needed.
    expect((await writer.post(`/admin/campaigns/${c.id}/submit`).expect(200)).body).toMatchObject({
      status: 'scheduled',
      eligibleCount: 2,
    });
    await sendAll(c.id);
    const given = await ctx.prisma.notification.findMany({ where: { campaignId: c.id } });
    expect(given.map((n) => n.userId).sort()).toEqual([kwame.userId, yaw.userId].sort());
    expect(given.every((n) => n.app === 'driver' && n.kind === 'campaign')).toBe(true);

    const mine = given.find((n) => n.userId === kwame.userId)!;
    // The customer app cannot open a driver notification.
    await someCustomer.as.post(`/customers/me/notifications/${mine.id}/opened`).expect(404);
    await kwame.as.post(`/drivers/me/notifications/${mine.id}/opened`).expect(200, { ok: true });
    expect((await viewer.get(`/admin/campaigns/${c.id}/results`).expect(200)).body).toMatchObject({
      given: 2,
      opened: 1,
    });

    // A text-only campaign has no app alert, so no open figure.
    const texts = (
      await writer
        .post('/admin/campaigns')
        .send({ ...body, channel: 'sms' })
        .expect(201)
    ).body;
    expect(
      (await viewer.get(`/admin/campaigns/${texts.id}/results`).expect(200)).body.opened,
    ).toBeNull();
  });

  it('waits for a second person on campaigns to everyone, and records every step', async () => {
    await customer({ offers: true });
    const c = (
      await writer
        .post('/admin/campaigns')
        .send({ ...draft([]), audience: 'all_customers', picks: [] })
        .expect(201)
    ).body;
    const sub = (await writer.post(`/admin/campaigns/${c.id}/submit`).expect(200)).body;
    expect(sub.status).toBe('awaiting_approval');
    expect((sub as Campaign).approval.reasons.map((r) => r.code)).toContain('everyone');
    expect((await writer.post(`/admin/campaigns/${c.id}/approve`).expect(403)).body.code).toBe(
      'SAME_PERSON',
    );
    expect(
      (await approver.post(`/admin/campaigns/${c.id}/approve`).expect(200)).body,
    ).toMatchObject({
      status: 'scheduled',
      approval: { approvedBy: 'Kofi Approver' },
    });
    await writer.post(`/admin/campaigns/${c.id}/pause`).expect(200);
    await writer.post(`/admin/campaigns/${c.id}/resume`).expect(200);
    await writer.post(`/admin/campaigns/${c.id}/cancel`).send({ reason: 'Wrong week' }).expect(200);
    await writer.post(`/admin/campaigns/${c.id}/resume`).expect(409);
    const audit = await ctx.prisma.auditEvent.findMany({
      where: { resourceType: 'campaign', resourceId: c.id },
      orderBy: { occurredAt: 'asc' },
    });
    expect(audit.map((e) => e.action)).toEqual([
      'campaign.created',
      'campaign.submitted',
      'campaign.approved',
      'campaign.paused',
      'campaign.resumed',
      'campaign.cancelled',
    ]);
  });

  it('is not scheduled on an occasion day nobody confirmed', async () => {
    const cal = (await viewer.get('/admin/occasions?year=2027').expect(200)).body as Calendar;
    const eid = cal.occasions.find((o) => o.key === 'eid_al_fitr')!;
    const day = cal.dates.find((d) => d.occasionId === eid.id)!;
    const a = await customer({ offers: true });
    const c = (
      await writer
        .post('/admin/campaigns')
        .send(draft([a], { occasionId: eid.id, occasionOn: day.startsOn }))
        .expect(201)
    ).body;
    expect((await writer.post(`/admin/campaigns/${c.id}/submit`).expect(409)).body.code).toBe(
      'OCCASION_UNCONFIRMED',
    );
    await writer
      .post(`/admin/occasions/${eid.id}/dates`)
      .send({ startsOn: day.startsOn, note: 'Moon sighted' })
      .expect(200);
    await writer.post(`/admin/campaigns/${c.id}/submit`).expect(200);
    const after = (await viewer.get('/admin/occasions?year=2027').expect(200)).body as Calendar;
    expect(after.dates.find((d) => d.occasionId === eid.id)).toMatchObject({
      confidence: 'confirmed',
      confirmedBy: 'Ama Writer',
    });
  });

  it('keeps a code for the people who got the campaign', async () => {
    const code = `CMP${tag()}`;
    await promoter
      .post('/admin/promos')
      .send({
        code,
        kind: 'cedis',
        amount: 10,
        maxUses: 50,
        worksOn: 'all',
        lastDay: inHours(24 * 30).slice(0, 10),
      })
      .expect(201);
    const got = await customer({ offers: true });
    const left = await customer();
    const c = (
      await writer
        .post('/admin/campaigns')
        .send(draft([got, left], { promoCode: code, promoForRecipientsOnly: true }))
        .expect(201)
    ).body;
    expect(c.promo).toMatchObject({ code, forRecipientsOnly: true });
    await writer.post(`/admin/campaigns/${c.id}/submit`).expect(200);
    await sendAll(c.id);
    const n = await ctx.prisma.notification.findFirstOrThrow({ where: { campaignId: c.id } });
    expect(n.body).toContain(`Code: ${code}`);
    expect((await got.as.post('/promos/check').send({ code }).expect(200)).body.code).toBe(code);
    expect((await left.as.post('/promos/check').send({ code }).expect(409)).body.code).toBe(
      'PROMO_NOT_FOR_YOU',
    );
    expect(
      JSON.stringify((await left.as.get('/customers/me/promos').expect(200)).body),
    ).not.toContain(code);
  });

  it('greets people on their birthday once a year, only when they turned it on', async () => {
    const now = new Date();
    const dob = `${now.getUTCFullYear() - 30}-${now.toISOString().slice(5, 10)}`;
    const safeDob = dob.endsWith('-02-29') ? `${now.getUTCFullYear() - 32}-02-29` : dob;
    const on = await customer();
    await on.as.patch('/customers/me/settings').send({ birthdayGreetings: true }).expect(422);
    await on.as
      .patch('/customers/me/settings')
      .send({ dateOfBirth: safeDob, birthdayGreetings: true })
      .expect(200);
    // Under 18 is refused.
    await on.as
      .patch('/customers/me/settings')
      .send({ dateOfBirth: `${now.getUTCFullYear() - 10}-01-01` })
      .expect(400);
    const off = await customer();
    await off.as.patch('/customers/me/settings').send({ dateOfBirth: safeDob }).expect(200);

    await writer
      .put('/admin/birthdays/customer')
      .send({
        enabled: true,
        title: 'Happy birthday!',
        body: 'TON X wishes you an amazing year ahead.',
      })
      .expect(200);
    const today = now.toISOString().slice(0, 10);
    await runner.birthdays(new Date(`${today}T07:00:00Z`));
    expect(
      await ctx.prisma.notification.count({ where: { userId: on.userId, kind: 'birthday' } }),
    ).toBe(0);
    await runner.birthdays(new Date(`${today}T09:00:00Z`));
    await runner.birthdays(new Date(`${today}T09:00:00Z`));
    // Another copy (or a restart) running it again gives no second greeting.
    (runner as unknown as { birthdaysDoneOn?: string }).birthdaysDoneOn = undefined;
    await runner.birthdays(new Date(`${today}T10:00:00Z`));
    const greeted = await ctx.prisma.notification.findMany({
      where: { userId: on.userId, kind: 'birthday' },
    });
    expect(greeted).toHaveLength(1);
    expect(greeted[0].body).not.toContain(safeDob.slice(0, 4));
    expect(
      await ctx.prisma.notification.count({ where: { userId: off.userId, kind: 'birthday' } }),
    ).toBe(0);

    const view = (await viewer.get('/admin/birthdays').expect(200)).body as { app: string }[];
    expect(view.find((g) => g.app === 'customer')).toMatchObject({
      enabled: true,
    });
    expect(JSON.stringify(view)).not.toContain(safeDob);
    // The date of birth never goes in the audit log.
    const audit = await ctx.prisma.auditEvent.findMany({
      where: { action: 'customer.settings_changed', resourceId: on.userId },
      select: { changes: true, reason: true },
    });
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(safeDob);
  });
});
