import { randomBytes } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { createStaff, staffSignIn } from '../setup/clients.js';

const IP = '10.4.7.1';

/** Admin truck types (step 5, D-030). Types made here are named "Test …". */
describe('admin truck types (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let editor: Awaited<ReturnType<typeof staffSignIn>>;
  let viewer: Awaited<ReturnType<typeof staffSignIn>>;
  const name = () => `Test Hauler ${randomBytes(3).toString('hex')}`;

  beforeAll(async () => {
    ctx = await createTestApp();
    editor = await staffSignIn(
      ctx,
      IP,
      await createStaff(ctx, { permissions: ['trucks.view', 'trucks.edit'] }),
    );
    viewer = await staffSignIn(ctx, IP, await createStaff(ctx, { permissions: ['trucks.view'] }));
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('lists every type with the admin-only licence note', async () => {
    const res = await viewer.get('/admin/truck-types').expect(200);
    const kia = (res.body as { name: string }[]).find((t) => t.name === 'Kia Bongo');
    expect(kia).toEqual({
      id: expect.any(String),
      name: 'Kia Bongo',
      category: 'light',
      canCarry: 'Up to 1.2 tonnes',
      goodFor: 'Home moves, furniture',
      licenceClass: '',
      art: 'light-kia-bongo',
      hidden: false,
    });
  });

  it('adds a type hidden from the apps, with no drawing yet, and records it', async () => {
    const n = name();
    const res = await editor
      .post('/admin/truck-types')
      .send({ name: n, category: 'cargo', canCarry: 'Up to 12 tonnes', goodFor: 'Cement' })
      .expect(201);
    expect(res.body).toMatchObject({ name: n, hidden: true, licenceClass: '' });
    expect(res.body).not.toHaveProperty('art');
    const apps = await editor.get('/trucks/types').expect(200);
    expect((apps.body as { name: string }[]).some((t) => t.name === n)).toBe(false);
    const audit = await ctx.prisma.auditEvent.findFirst({
      where: { resourceId: res.body.id, action: 'truck_type.created' },
    });
    expect(audit?.category).toBe('vehicle');
  });

  it('refuses a name already used, whatever the letter case', async () => {
    const n = name();
    await editor
      .post('/admin/truck-types')
      .send({ name: n, category: 'cargo', canCarry: 'x y' })
      .expect(201);
    await editor
      .post('/admin/truck-types')
      .send({ name: `  ${n.toUpperCase()} `, category: 'light', canCarry: 'x y' })
      .expect(409, { code: 'NAME_TAKEN' });
    const kia = await ctx.prisma.truckType.findFirstOrThrow({ where: { name: 'Kia Bongo' } });
    const mine = await editor
      .post('/admin/truck-types')
      .send({ name: name(), category: 'cargo', canCarry: 'x y' });
    await editor
      .patch(`/admin/truck-types/${mine.body.id}`)
      .send({ name: 'kia bongo' })
      .expect(409);
    await editor.get(`/admin/truck-types/${kia.id}`).expect(200);
  });

  it('changes, shows and hides a type; each change is recorded with before and after', async () => {
    const created = await editor
      .post('/admin/truck-types')
      .send({ name: name(), category: 'cargo', canCarry: 'Up to 9 tonnes' })
      .expect(201);
    const id = created.body.id as string;
    await editor
      .patch(`/admin/truck-types/${id}`)
      .send({ canCarry: 'Up to 10 tonnes', licenceClass: 'Class C' })
      .expect(200);
    // Customers cannot book a type without a price (D-049).
    await editor
      .patch(`/admin/truck-types/${id}`)
      .send({ hidden: false })
      .expect(409, { code: 'NO_PRICE' });
    await ctx.prisma.truckPrice.create({ data: { truckTypeId: id, baseP: 30000, perKmP: 2000 } });
    const shown = await editor
      .patch(`/admin/truck-types/${id}`)
      .send({ hidden: false })
      .expect(200);
    expect(shown.body).toMatchObject({
      hidden: false,
      canCarry: 'Up to 10 tonnes',
      licenceClass: 'Class C',
    });
    const apps = await editor.get('/trucks/types').expect(200);
    const inApp = (apps.body as { id: string }[]).find((t) => t.id === id);
    expect(inApp).toBeDefined();
    expect(inApp).not.toHaveProperty('licenceClass');

    const records = await ctx.prisma.auditEvent.findMany({
      where: { resourceId: id },
      orderBy: { seq: 'asc' },
    });
    expect(records.map((r) => r.action)).toEqual([
      'truck_type.created',
      'truck_type.changed',
      'truck_type.shown',
    ]);
    expect(records[1].changes).toEqual([
      { field: 'canCarry', label: 'Can carry', before: 'Up to 9 tonnes', after: 'Up to 10 tonnes' },
      { field: 'licenceClass', label: 'Licence class needed', before: null, after: 'Class C' },
    ]);
  });

  it('lets staff who can only look see types but not change them', async () => {
    const kia = await ctx.prisma.truckType.findFirstOrThrow({ where: { name: 'Kia Bongo' } });
    await viewer.patch(`/admin/truck-types/${kia.id}`).send({ hidden: true }).expect(403);
    await viewer
      .post('/admin/truck-types')
      .send({ name: name(), category: 'cargo', canCarry: 'x y' })
      .expect(403);
    await editor.get('/admin/truck-types/00000000-0000-7000-8000-000000000000').expect(404);
    await editor.get('/admin/truck-types/not-an-id').expect(400);
  });
});
