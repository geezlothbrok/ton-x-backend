import { createTestApp } from '../setup/app.js';
import { phoneSignIn, type SignedInUser } from '../setup/clients.js';

const IP = '10.4.2.1';

/** The driver app's own account (step 4). */
describe('driver account (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let me: SignedInUser;

  beforeAll(async () => {
    ctx = await createTestApp();
    me = await phoneSignIn(ctx, IP, 'driver');
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('shows the profile, with nothing made up', async () => {
    const res = await me.as.get('/drivers/me/profile').expect(200);
    expect(res.body).toEqual({
      fullName: '',
      phone: me.phone,
      city: '',
      emergency: null,
      rating: 0,
      truckName: '',
    });
  });

  it('changes the city and emergency contact, and can clear the contact', async () => {
    const res = await me.as
      .patch('/drivers/me/profile')
      .send({ city: 'Kumasi', emergency: { name: 'Akosua Mensah', phone: '+233245550111' } })
      .expect(200);
    expect(res.body).toMatchObject({
      city: 'Kumasi',
      emergency: { name: 'Akosua Mensah', phone: '+233245550111' },
    });
    await me.as
      .patch('/drivers/me/profile')
      .send({ emergency: { name: 'Akosua', phone: '0245550111' } })
      .expect(400);
    const cleared = await me.as.patch('/drivers/me/profile').send({ emergency: null }).expect(200);
    expect(cleared.body.emergency).toBeNull();
  });

  it('cannot change the name (support does that)', async () => {
    const res = await me.as
      .patch('/drivers/me/profile')
      .send({ fullName: 'Someone Else', city: 'Tema' })
      .expect(200);
    expect(res.body.fullName).toBe('');
  });

  it('settings start as in the app and save one field at a time', async () => {
    const start = await me.as.get('/drivers/me/settings').expect(200);
    expect(start.body).toEqual({
      loudRing: true,
      voiceDirections: true,
      longTrips: true,
      sound: true,
      vibration: true,
      tripUpdates: true,
      general: true,
      promotions: false,
      language: 'en',
      birthdayGreetings: false,
    });
    const res = await me.as.patch('/drivers/me/settings').send({ loudRing: false }).expect(200);
    expect(res.body.loudRing).toBe(false);
  });

  it('a customer token does not open the driver account', async () => {
    const c = await phoneSignIn(ctx, IP, 'customer');
    await c.as.get('/drivers/me/profile').expect(401);
  });

  it('deleting the driver account ends the driver sessions', async () => {
    const d = await phoneSignIn(ctx, IP, 'driver');
    await d.as.delete('/drivers/me').expect(200);
    await d.as.get('/drivers/me/profile').expect(401);
    const record = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'driver.account_deleted', driverId: d.userId },
    });
    expect(record).not.toBeNull();
  });
});
