import { createTestApp } from '../setup/app.js';
import { phoneSignIn } from '../setup/clients.js';
import { fakeJpeg } from '../setup/drivers.js';

let ipCount = 0;
const nextIp = () => `10.78.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;

/** "Change photo" on the customer's profile (CEditProfile, D-107). */
describe('customer photo (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const keyOf = async (userId: string) =>
    (await ctx.prisma.customerProfile.findUniqueOrThrow({ where: { userId } })).photoKey;

  it('stores the photo, links it, replaces it and removes it, with its file', async () => {
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    await c.as.post('/customers/me/profile').send({ fullName: 'Ama Photo' }).expect(200);
    expect((await c.as.get('/customers/me').expect(200)).body).not.toHaveProperty('photoUrl');

    const put = () => c.as.put('/customers/me/photo').set('Content-Type', 'image/jpeg');
    const first = await put().send(fakeJpeg(2052)).expect(200);
    expect(first.body).toMatchObject({ fullName: 'Ama Photo', photoUrl: expect.any(String) });
    const firstKey = await keyOf(c.userId);
    expect(firstKey).toMatch(new RegExp(`^customers/${c.userId}/photo/[0-9a-f-]+\\.jpg$`));
    await expect(ctx.storage.read(firstKey!)).resolves.toBeDefined();
    expect((await c.as.get('/customers/me').expect(200)).body.photoUrl).toEqual(
      expect.any(String),
    );

    // A new photo replaces the old one; the old file goes.
    await put().send(fakeJpeg(3000)).expect(200);
    const secondKey = await keyOf(c.userId);
    expect(secondKey).not.toBe(firstKey);
    await expect(ctx.storage.read(firstKey!)).rejects.toThrow();

    // Only photos, and only real ones.
    await c.as
      .put('/customers/me/photo')
      .set('Content-Type', 'text/plain')
      .send('hello')
      .expect(415);
    await put()
      .send(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2000, 1)]))
      .expect(422, { code: 'NOT_A_PHOTO' });
    expect(await keyOf(c.userId)).toBe(secondKey);

    // Every change is in the audit log.
    const changes = await ctx.prisma.auditEvent.count({
      where: { action: 'customer.profile_changed', resourceId: c.userId },
    });
    expect(changes).toBeGreaterThanOrEqual(3);

    const removed = await c.as.delete('/customers/me/photo').expect(200);
    expect(removed.body).not.toHaveProperty('photoUrl');
    expect(await keyOf(c.userId)).toBeNull();
    await expect(ctx.storage.read(secondKey!)).rejects.toThrow();
  });

  it('deletes the photo with the account', async () => {
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    await c.as.post('/customers/me/profile').send({ fullName: 'Kofi Leaving' }).expect(200);
    await c.as
      .put('/customers/me/photo')
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg(2052))
      .expect(200);
    const key = await keyOf(c.userId);
    await c.as.delete('/customers/me').expect(200);
    await expect(ctx.storage.read(key!)).rejects.toThrow();
  });
});
