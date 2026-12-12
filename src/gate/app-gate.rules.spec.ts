import {
  appOf,
  gateAnswer,
  keepsTripGoing,
  olderThan,
  type GateSettings,
} from './app-gate.rules.js';

const OPEN: GateSettings = {
  maintenance: false,
  maintenanceUntil: null,
  minVersion: {},
  storeUrl: {},
};

describe('app gate rules (D-094)', () => {
  it('reads the app from the platform header', () => {
    expect(appOf('customer-ios')).toEqual({ app: 'customer', os: 'ios' });
    expect(appOf('driver-android')).toEqual({ app: 'driver', os: 'android' });
    expect(appOf('admin-web')).toBeNull();
    expect(appOf(undefined)).toBeNull();
  });

  it('compares versions by number', () => {
    expect(olderThan('1.4.10', '1.5.0')).toBe(true);
    expect(olderThan('1.10.0', '1.9.9')).toBe(false);
    expect(olderThan('2.0', '2.0.0')).toBe(false);
    expect(olderThan('1.5.0', '1.5.0')).toBe(false);
    // Unreadable: never sent to the store by mistake.
    expect(olderThan('dev', '1.0.0')).toBe(false);
    expect(olderThan(undefined, '1.0.0')).toBe(false);
  });

  it('keeps the requests a running trip needs', () => {
    expect(keepsTripGoing('driver', '/drivers/me/trip')).toBe(true);
    expect(keepsTripGoing('driver', '/drivers/me/trip/deliver')).toBe(true);
    expect(keepsTripGoing('driver', '/drivers/me/location')).toBe(true);
    expect(keepsTripGoing('driver', '/trip-photos/abc')).toBe(true);
    expect(keepsTripGoing('driver', '/drivers/me/online')).toBe(false);
    expect(keepsTripGoing('customer', '/trips/TX-20511')).toBe(true);
    expect(keepsTripGoing('customer', '/trips/TX-20511/messages')).toBe(true);
    expect(keepsTripGoing('customer', '/trips')).toBe(false);
    expect(keepsTripGoing('customer', '/bookings')).toBe(false);
    expect(keepsTripGoing('customer', '/auth/refresh')).toBe(true);
    // The other app's trip paths are not open to it.
    expect(keepsTripGoing('customer', '/drivers/me/trip')).toBe(false);
  });

  it('answers maintenance and old apps, but never for a running trip', () => {
    const app = { platform: 'customer-android', version: '1.0.0', path: '/bookings' };
    expect(gateAnswer(app, OPEN)).toBeNull();
    const down = { ...OPEN, maintenance: true, maintenanceUntil: '2026-12-13T04:00:00.000Z' };
    expect(gateAnswer(app, down)).toEqual({
      status: 503,
      body: { code: 'MAINTENANCE', until: '2026-12-13T04:00:00.000Z' },
    });
    expect(gateAnswer({ ...app, path: '/trips/TX-1' }, down)).toBeNull();
    // Admin and web pages are not the apps.
    expect(gateAnswer({ ...app, platform: undefined }, down)).toBeNull();

    const old = {
      ...OPEN,
      minVersion: { customer: '1.2.0' },
      storeUrl: { 'customer-ios': 'https://apps.apple.com/app/id1' },
    };
    expect(gateAnswer(app, old)).toEqual({
      status: 426,
      body: { code: 'UPDATE_REQUIRED', storeUrl: null },
    });
    expect(gateAnswer({ ...app, platform: 'customer-ios' }, old)?.body).toEqual({
      code: 'UPDATE_REQUIRED',
      storeUrl: 'https://apps.apple.com/app/id1',
    });
    // The driver's minimum is separate.
    expect(gateAnswer({ ...app, platform: 'driver-android' }, old)).toBeNull();
    // An update comes first: maintenance ends, the old app still cannot work.
    expect(gateAnswer(app, { ...old, maintenance: true })?.status).toBe(426);
  });
});
