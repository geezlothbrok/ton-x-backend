import { randomBytes } from 'node:crypto';
import type { z } from 'zod';
import type {
  driverRoadRuleList,
  roadRule,
  roadRuleList,
} from '../../src/road-rules/road-rules.views.js';
import { createTestApp } from '../setup/app.js';
import {
  caller,
  createStaff,
  phoneSignIn,
  staffSignIn,
  type SignedInUser,
} from '../setup/clients.js';

type Rule = z.infer<typeof roadRule>;
type Rows = z.infer<typeof roadRuleList>;
type DriverRules = z.infer<typeof driverRoadRuleList>;
type Staff = Awaited<ReturnType<typeof staffSignIn>>;

let ipCount = 0;
const nextIp = () => `10.42.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;

const SEEDED = [
  'night-loading',
  'axle-load',
  'securing',
  'speed',
  'licence-classes',
  'papers',
  'rest',
];

/**
 * Road rules (D-026, D-037): the admin pages and the driver app. Runs alone (test/alone):
 * a publish drivers must confirm notifies every approved driver, which other files' driver
 * notification lists would see.
 */
describe('road rules (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let support: Staff;
  let viewer: Staff;
  let driver: SignedInUser;
  let pending: SignedInUser;
  const tag = randomBytes(3).toString('hex');

  const body = (patch: object = {}) => ({
    title: `Test loading at night ${tag}`,
    summary: 'Park off the road with hazard lights on while loading after dark.',
    whatToDo: 'Use the hazard lights and a reflective triangle.',
    appliesTo: 'All goods vehicles',
    inForceFrom: '2027-01-01',
    penalty: 'GH₵ 300',
    sourceUrl: 'https://dvla.gov.gh/road-rules/night',
    mustConfirm: true,
    ...patch,
  });
  const driverRules = async (d = driver) =>
    (await d.as.get('/drivers/me/road-rules').expect(200)).body as DriverRules;

  beforeAll(async () => {
    ctx = await createTestApp();
    support = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, {
        permissions: ['rules.view', 'rules.change'],
        role: 'support',
        name: 'Esi Mensah',
      }),
    );
    viewer = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['rules.view'] }),
    );
    driver = await phoneSignIn(ctx, nextIp(), 'driver');
    await ctx.prisma.driverProfile.update({
      where: { userId: driver.userId },
      data: {
        fullName: 'Rule Reader',
        approval: 'approved',
        submittedAt: new Date(),
        approvedAt: new Date(),
      },
    });
    pending = await phoneSignIn(ctx, nextIp(), 'driver');
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('lists the seven starting rules with stand-in wording, for staff with rules.view', async () => {
    const rows = (await viewer.get('/admin/road-rules').expect(200)).body as Rows;
    const seeded = rows.filter((r) => SEEDED.includes(r.id));
    expect(seeded.map((r) => r.id)).toEqual(SEEDED);
    expect(seeded[0]).toMatchObject({
      title: 'Loading and parking at night',
      appliesTo: 'All goods vehicles',
      inForceFrom: null,
      draft: true,
      status: 'live',
    });
    expect(seeded[0].drivers).toBeGreaterThanOrEqual(1);

    const one = (await viewer.get('/admin/road-rules/speed').expect(200)).body as Rule;
    expect(one).toMatchObject({ id: 'speed', penalty: 'To be confirmed', sourceUrl: null });
    expect(one.updatedBy).toBeUndefined();
    await viewer.get('/admin/road-rules/nope').expect(404, { code: 'NOT_FOUND' });

    await caller(ctx.http, nextIp()).get('/admin/road-rules').expect(401);
    const nobody = await staffSignIn(
      ctx,
      nextIp(),
      await createStaff(ctx, { permissions: ['reports.view'] }),
    );
    await nobody.get('/admin/road-rules').expect(403, { code: 'NOT_ALLOWED' });
  });

  it('shows drivers the rules, stand-in wording never new; any driver account can read', async () => {
    const list = await driverRules(pending);
    const speed = list.find((r) => r.id === 'speed')!;
    expect(speed).toMatchObject({ icon: 'road', isNew: false, draft: true, inForceFrom: null });
    expect(list.find((r) => r.id === 'rest')?.icon).toBe('clock');
    await caller(ctx.http, nextIp()).get('/drivers/me/road-rules').expect(401);
  });

  it('refuses a publish without rules.change, recording the refusal', async () => {
    await viewer.post('/admin/road-rules').send(body()).expect(403, { code: 'NOT_ALLOWED' });
    const denied = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'access.denied', resourceId: 'POST /api/v1/admin/road-rules' },
      orderBy: { seq: 'desc' },
    });
    expect(denied.reason).toBe('Needs rules.change');
  });

  it('checks every field and the official source', async () => {
    const no = async (patch: object) =>
      (await support.post('/admin/road-rules').send(body(patch)).expect(422)).body as object;
    expect(await no({ sourceUrl: 'https://example.com/rules' })).toEqual({
      code: 'NOT_OFFICIAL',
      field: 'sourceUrl',
    });
    expect(await no({ sourceUrl: 'http://dvla.gov.gh/x' })).toEqual({
      code: 'NOT_OFFICIAL',
      field: 'sourceUrl',
    });
    expect(await no({ summary: '   ' })).toEqual({ code: 'INVALID', field: 'summary' });
    expect(await no({ title: 'x'.repeat(81) })).toEqual({ code: 'INVALID', field: 'title' });
    expect(await no({ inForceFrom: '2027-02-30' })).toEqual({
      code: 'INVALID',
      field: 'inForceFrom',
    });
    await support.post('/admin/road-rules').send({ title: 'x' }).expect(400);
  });

  let ruleId = '';

  it('publishes a new rule: new for every driver, notified, audited', async () => {
    const res = await support
      .post('/admin/road-rules')
      .send(body({ title: `  Test loading at night ${tag} ` }))
      .expect(200);
    const r = res.body as Rule;
    ruleId = r.id;
    expect(r).toMatchObject({
      title: `Test loading at night ${tag}`,
      inForceFrom: '2027-01-01',
      draft: false,
      mustConfirm: true,
      status: 'new',
      readBy: 0,
      updatedBy: 'Esi Mensah',
    });
    const rows = (await support.get('/admin/road-rules').expect(200)).body as Rows;
    expect(rows[0].id).toBe(ruleId); // newest first

    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'road_rule.added', resourceId: ruleId },
    });
    expect(audit).toMatchObject({ resourceType: 'road-rule', category: 'administration' });
    expect(audit.changes).toContainEqual({
      field: 'sourceUrl',
      label: 'Source',
      before: null,
      after: 'https://dvla.gov.gh/road-rules/night',
    });
    expect(audit.changes).toContainEqual({
      field: 'mustConfirm',
      label: 'Drivers must confirm',
      before: null,
      after: 'Yes',
    });

    // Approved drivers are told; a driver still waiting for approval is not.
    const news = (await driver.as.get('/drivers/me/notifications').expect(200)).body as {
      title: string;
      body: string;
      link: string | null;
      icon: string;
    }[];
    expect(news).toContainEqual(
      expect.objectContaining({
        title: 'New road rule to read',
        body: `Test loading at night ${tag}. Read and confirm it before your next trip.`,
        link: '/rules',
        icon: 'road',
      }),
    );
    expect(
      await ctx.prisma.notification.count({ where: { userId: pending.userId, kind: 'road_rule' } }),
    ).toBe(0);

    const mine = (await driverRules()).find((x) => x.id === ruleId)!;
    expect(mine).toMatchObject({ isNew: true, icon: 'road', draft: false, penalty: 'GH₵ 300' });
  });

  it('"I have read this" clears New and counts for the rule', async () => {
    await driver.as.post(`/drivers/me/road-rules/${ruleId}/read`).expect(200, { ok: true });
    await driver.as.post(`/drivers/me/road-rules/${ruleId}/read`).expect(200, { ok: true });
    expect((await driverRules()).find((x) => x.id === ruleId)?.isNew).toBe(false);
    // A pending driver's read is kept but not counted (only approved drivers are).
    await pending.as.post(`/drivers/me/road-rules/${ruleId}/read`).expect(200);
    const r = (await support.get(`/admin/road-rules/${ruleId}`).expect(200)).body as Rule;
    expect(r.readBy).toBe(1);
    await driver.as.post('/drivers/me/road-rules/nope/read').expect(404, { code: 'NOT_FOUND' });
  });

  it('publishing a change drivers must confirm asks every driver again', async () => {
    const res = await support
      .put(`/admin/road-rules/${ruleId}`)
      .send(body({ penalty: 'GH₵ 400', id: ruleId }))
      .expect(200);
    expect(res.body).toMatchObject({ penalty: 'GH₵ 400', readBy: 0, status: 'new' });
    expect((await driverRules()).find((x) => x.id === ruleId)?.isNew).toBe(true);
    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'road_rule.published', resourceId: ruleId },
      orderBy: { seq: 'desc' },
    });
    expect(audit.changes).toEqual([
      { field: 'penalty', label: 'Penalty', before: 'GH₵ 300', after: 'GH₵ 400' },
      { field: 'confirm', label: 'Drivers confirm again', after: 'Yes' },
    ]);
    expect(
      await ctx.prisma.notification.count({
        where: { userId: driver.userId, kind: 'road_rule', title: 'A road rule changed' },
      }),
    ).toBe(1);

    // Without "Drivers must confirm": no one is asked or told; reads still count.
    await driver.as.post(`/drivers/me/road-rules/${ruleId}/read`).expect(200);
    const quiet = await support
      .put(`/admin/road-rules/${ruleId}`)
      .send(body({ whatToDo: 'Use the hazard lights.', mustConfirm: false }))
      .expect(200);
    expect(quiet.body).toMatchObject({ mustConfirm: false, readBy: 1, status: 'live' });
    expect((await driverRules()).find((x) => x.id === ruleId)?.isNew).toBe(false);
    expect(
      await ctx.prisma.notification.count({ where: { userId: driver.userId, kind: 'road_rule' } }),
    ).toBe(2);

    await support.put('/admin/road-rules/nope').send(body()).expect(404, { code: 'NOT_FOUND' });
    await viewer.put(`/admin/road-rules/${ruleId}`).send(body()).expect(403);
  });

  it('publishing over stand-in wording makes it official', async () => {
    const id = `test-draft-${tag}`;
    await ctx.prisma.roadRule.create({
      data: {
        id,
        title: `Test draft ${tag}`,
        summary: 'Stand-in',
        whatToDo: 'Ask support',
        appliesTo: 'All goods vehicles',
        penalty: 'To be confirmed',
        draft: true,
        mustConfirm: false,
      },
    });
    const r = (
      await support
        .put(`/admin/road-rules/${id}`)
        .send(body({ title: `Test draft ${tag}`, mustConfirm: false }))
        .expect(200)
    ).body as Rule;
    expect(r).toMatchObject({ draft: false, sourceUrl: 'https://dvla.gov.gh/road-rules/night' });
    const audit = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'road_rule.published', resourceId: id },
    });
    expect((audit.changes as { label: string }[])[0]).toEqual({
      field: 'draft',
      label: 'Wording',
      before: 'Stand-in',
      after: 'Official',
    });
  });
});
