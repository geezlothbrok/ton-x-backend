import { randomUUID } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { createStaff, staffSignIn } from '../setup/clients.js';
import { uniquePhone } from '../setup/prisma.js';

const IP = '10.4.3.1';
const ids = (res: { body: unknown }) =>
  (res.body as { rows: { id: string }[] }).rows.map((r) => r.id);

/** Admin Customers: list, search, detail, block (step 4). */
describe('admin customers (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let support: Awaited<ReturnType<typeof staffSignIn>>;
  let viewer: Awaited<ReturnType<typeof staffSignIn>>;
  // Starts with a letter: an all-digit tag would be searched as a phone number.
  const tag = `t${randomUUID().slice(0, 6)}`;

  const customer = (fullName: string, bookingFor?: 'personal' | 'business') =>
    ctx.prisma.user.create({
      data: { phone: uniquePhone(), customer: { create: { fullName, bookingFor } } },
    });

  beforeAll(async () => {
    ctx = await createTestApp();
    const s = await createStaff(ctx, {
      permissions: ['customers.view', 'customers.change'],
      role: 'support',
      name: 'Esi Support',
    });
    const v = await createStaff(ctx, { permissions: ['customers.view'] });
    support = await staffSignIn(ctx, IP, s);
    viewer = await staffSignIn(ctx, IP, v);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('needs customers.view, and records the refusal', async () => {
    const outsider = await createStaff(ctx, { permissions: ['bookings.view'] });
    const as = await staffSignIn(ctx, IP, outsider);
    const res = await as.get('/admin/customers').expect(403);
    expect(res.body).toEqual({ code: 'NOT_ALLOWED' });
    const record = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'access.denied', staffId: outsider.id },
    });
    expect(record).toMatchObject({ security: true, reason: 'Needs customers.view' });
  });

  it('searches by name and by phone written the local way', async () => {
    const ama = await customer(`Ama ${tag}`);
    const byName = await viewer.get(`/admin/customers?q=ama ${tag}`).expect(200);
    expect(byName.body.rows).toEqual([
      {
        id: ama.id,
        name: `Ama ${tag}`,
        type: 'person',
        phone: ama.phone,
        trips: 0,
        spent: 0,
        blocked: false,
      },
    ]);
    const local = `0${ama.phone!.slice(4)}`;
    const byPhone = await viewer.get(`/admin/customers?q=${local}`).expect(200);
    expect(ids(byPhone)).toEqual([ama.id]);
  });

  it('filters businesses and blocked customers', async () => {
    const shop = await customer(`Shop ${tag}`, 'business');
    const res = await viewer.get(`/admin/customers?filter=business&q=${tag}`).expect(200);
    expect(ids(res)).toEqual([shop.id]);
    await support
      .post(`/admin/customers/${shop.id}/block`)
      .send({ length: '7d', reason: 'Fake bookings' })
      .expect(200);
    const blocked = await viewer.get(`/admin/customers?filter=blocked&q=${tag}`).expect(200);
    expect(blocked.body.rows).toEqual([expect.objectContaining({ id: shop.id, blocked: true })]);
  });

  it('shows one customer; unknown ids are 404 and malformed ids 400', async () => {
    const kofi = await customer(`Kofi ${tag}`);
    const res = await viewer.get(`/admin/customers/${kofi.id}`).expect(200);
    expect(res.body).toEqual({
      id: kofi.id,
      name: `Kofi ${tag}`,
      type: 'person',
      phone: kofi.phone,
      trips: { rows: [], total: 0, cancelled: 0, completed: 0 },
      spent: 0,
      discounts: [],
      lateFees: [],
      rating: { score: 0, count: 0 },
      maxDiscount: 500,
    });
    await viewer.get(`/admin/customers/${randomUUID()}`).expect(404);
    await viewer.get('/admin/customers/not-an-id').expect(400);
  });

  it('blocking needs customers.change, a reason, and only one block at a time', async () => {
    const yaw = await customer(`Yaw ${tag}`);
    await viewer
      .post(`/admin/customers/${yaw.id}/block`)
      .send({ length: '30d', reason: 'x' })
      .expect(403);
    const empty = await support
      .post(`/admin/customers/${yaw.id}/block`)
      .send({ length: '30d', reason: '  ' })
      .expect(422);
    expect(empty.body.code).toBe('REASON_NEEDED');
    const res = await support
      .post(`/admin/customers/${yaw.id}/block`)
      .send({ length: '30d', reason: 'Abused a driver' })
      .expect(200);
    expect(res.body.block).toMatchObject({
      length: '30d',
      reason: 'Abused a driver',
      by: 'Esi Support',
    });
    const days = (new Date(res.body.block.until).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(30);
    const again = await support
      .post(`/admin/customers/${yaw.id}/block`)
      .send({ length: 'review', reason: 'Again' })
      .expect(409);
    expect(again.body.code).toBe('ALREADY_BLOCKED');
  });

  it('two blocks sent at the same moment make one block', async () => {
    const efua = await customer(`Efua ${tag}`);
    const send = () =>
      support.post(`/admin/customers/${efua.id}/block`).send({ length: 'review', reason: 'Race' });
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    await expect(ctx.prisma.accountBlock.count({ where: { userId: efua.id } })).resolves.toBe(1);
  });

  it('unblocking lifts the block and records who did it', async () => {
    const abena = await customer(`Abena ${tag}`);
    await support
      .post(`/admin/customers/${abena.id}/block`)
      .send({ length: 'review', reason: 'Check ID' })
      .expect(200);
    const res = await support.delete(`/admin/customers/${abena.id}/block`).expect(200);
    expect(res.body.block).toBeUndefined();
    const block = await ctx.prisma.accountBlock.findFirstOrThrow({ where: { userId: abena.id } });
    expect(block.liftedAt).not.toBeNull();
    const records = await ctx.prisma.auditEvent.findMany({
      where: { customerId: abena.id },
      orderBy: { seq: 'asc' },
    });
    expect(records.map((r) => r.action)).toEqual(['customer.blocked', 'customer.unblocked']);
  });
});
