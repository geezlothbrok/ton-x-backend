import {
  appOf,
  approvalReasons,
  canDo,
  isBirthday,
  openedFigure,
  regionOf,
  wantsMarketing,
  windowProblem,
} from './campaign.rules.js';

describe('campaign rules (Spec §24, D-062)', () => {
  it('asks for a second person on campaigns to everyone, large ones and big discounts', () => {
    expect(approvalReasons({ audience: 'customers_with_trips', eligible: 40 })).toEqual([]);
    expect(approvalReasons({ audience: 'all_customers', eligible: 40 })).toEqual(['everyone']);
    expect(approvalReasons({ audience: 'customers_lapsed', eligible: 1001 })).toEqual(['large']);
    expect(approvalReasons({ audience: 'customers_lapsed', eligible: 1000 })).toEqual([]);
    expect(
      approvalReasons({
        audience: 'selected_customers',
        eligible: 3,
        promo: { kind: 'percent', amount: 30 },
      }),
    ).toEqual(['big_discount']);
    expect(
      approvalReasons({
        audience: 'selected_customers',
        eligible: 3,
        promo: { kind: 'cedis', amount: 99 },
      }),
    ).toEqual([]);
  });

  it('sends chosen drivers through the driver app, without the "everyone" approval', () => {
    expect(appOf('selected_drivers')).toBe('driver');
    expect(appOf('selected_customers')).toBe('customer');
    expect(approvalReasons({ audience: 'selected_drivers', eligible: 12 })).toEqual([]);
    expect(approvalReasons({ audience: 'selected_drivers', eligible: 1001 })).toEqual(['large']);
  });

  it('reports opens only for campaigns with an app alert (D-075)', () => {
    expect(openedFigure('app', 0)).toBe(0);
    expect(openedFigure('both', 7)).toBe(7);
    expect(openedFigure('sms', 7)).toBeNull();
  });

  it('allows only the status changes that make sense', () => {
    expect(canDo('edit', 'draft')).toBe(true);
    expect(canDo('edit', 'scheduled')).toBe(false);
    expect(canDo('approve', 'awaiting_approval')).toBe(true);
    expect(canDo('pause', 'sending')).toBe(true);
    expect(canDo('pause', 'draft')).toBe(false);
    expect(canDo('resume', 'paused')).toBe(true);
    expect(canDo('cancel', 'done')).toBe(false);
    expect(canDo('cancel', 'cancelled')).toBe(false);
  });

  it('checks the time window', () => {
    const now = new Date('2026-12-11T10:00:00Z');
    const at = (s: string) => new Date(s);
    expect(windowProblem(at('2026-12-20T08:00:00Z'), at('2026-12-26T20:00:00Z'), now)).toBeNull();
    expect(windowProblem(at('2026-12-20T08:00:00Z'), at('2026-12-19T08:00:00Z'), now)).toBe(
      'ENDS_BEFORE_START',
    );
    expect(windowProblem(at('2026-12-01T08:00:00Z'), at('2027-04-01T08:00:00Z'), now)).toBe(
      'TOO_LONG',
    );
    expect(windowProblem(at('2026-12-01T08:00:00Z'), at('2026-12-10T08:00:00Z'), now)).toBe(
      'ALREADY_ENDED',
    );
    expect(windowProblem(at('2026-12-20T08:00:00Z'), null, now)).toBeNull();
  });

  it('sends marketing only to people who turned it on, and texts only with texts on', () => {
    expect(wantsMarketing('customer', { offers: false, textMessages: true }, 'app')).toBe(false);
    expect(wantsMarketing('customer', { offers: true, textMessages: false }, 'app')).toBe(true);
    expect(wantsMarketing('customer', { offers: true, textMessages: false }, 'sms')).toBe(false);
    expect(wantsMarketing('customer', { offers: true, textMessages: false }, 'both')).toBe(false);
    expect(wantsMarketing('customer', { offers: true, textMessages: true }, 'both')).toBe(true);
    expect(wantsMarketing('driver', { promotions: false }, 'app')).toBe(false);
    expect(wantsMarketing('driver', { promotions: true }, 'sms')).toBe(true);
  });

  it('greets on the birthday, and on 28 February for 29 February in other years', () => {
    expect(isBirthday('1990-12-11', '2026-12-11')).toBe(true);
    expect(isBirthday('1990-12-11', '2026-12-12')).toBe(false);
    expect(isBirthday('2000-02-29', '2027-02-28')).toBe(true);
    expect(isBirthday('2000-02-29', '2028-02-28')).toBe(false);
    expect(isBirthday('2000-02-29', '2028-02-29')).toBe(true);
  });

  it('places a pickup in the region of the nearest capital', () => {
    expect(regionOf(5.6698, -0.0166)).toBe('Greater Accra'); // Tema
    expect(regionOf(6.7, -1.62)).toBe('Ashanti'); // Kumasi
    expect(regionOf(9.41, -0.85)).toBe('Northern'); // Tamale
    expect(regionOf(5.09, -1.35)).toBe('Central'); // Elmina
  });

  it('knows which app an audience is in', () => {
    expect(appOf('drivers_online')).toBe('driver');
    expect(appOf('customers_lapsed')).toBe('customer');
  });
});
