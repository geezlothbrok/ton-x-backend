import request from 'supertest';

// This file runs with maintenance on and an oldest customer version of 2.0.0. The
// environment is read when the app module is first imported, so it is changed here and
// the app is imported afterwards (each test file has its own modules).
process.env.MAINTENANCE = 'on';
process.env.MAINTENANCE_UNTIL = '2026-12-12T18:00:00.000Z';
process.env.MIN_VERSION_CUSTOMER = '2.0.0';
process.env.STORE_URL_CUSTOMER_IOS = 'https://apps.apple.com/app/id000';

/** Maintenance and "update needed" answers to the phone apps (D-027, D-094). */
describe('App gate (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof import('../setup/app.js').createTestApp>>;
  const get = (path: string, platform?: string, version = '2.0.0') => {
    const r = request(ctx.http).get(`/api/v1${path}`);
    return platform ? r.set('X-App-Platform', platform).set('X-App-Version', version) : r;
  };

  beforeAll(async () => {
    const { createTestApp } = await import('../setup/app.js');
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('answers maintenance to an app, with the expected end', async () => {
    const res = await get('/health', 'driver-android', '0.1.0');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'MAINTENANCE', until: '2026-12-12T18:00:00.000Z' });
  });

  it('asks an old customer app to update before anything else, with its store page', async () => {
    const ios = await get('/health', 'customer-ios', '1.9.9');
    expect(ios.status).toBe(426);
    expect(ios.body).toEqual({
      code: 'UPDATE_REQUIRED',
      storeUrl: 'https://apps.apple.com/app/id000',
    });
    const android = await get('/health', 'customer-android', '1.0.0');
    expect(android.body).toEqual({ code: 'UPDATE_REQUIRED', storeUrl: null });
  });

  it('keeps a running trip going: trip, location and session routes pass through', async () => {
    // Past the gate they reach the routes, which refuse for want of a session.
    for (const [path, platform] of [
      ['/trips/some-trip', 'customer-ios'],
      ['/drivers/me/trip', 'driver-ios'],
    ] as const) {
      expect((await get(path, platform)).status).toBe(401);
    }
    const refresh = await request(ctx.http)
      .post('/api/v1/auth/refresh')
      .set('X-App-Platform', 'customer-ios')
      .set('X-App-Version', '1.0.0')
      .send({});
    expect([400, 401]).toContain(refresh.status);
  });

  it('lets the admin dashboard and web pages through', async () => {
    expect((await get('/health')).status).toBe(200);
  });
});
