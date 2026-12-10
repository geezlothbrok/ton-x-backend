import { describe, expect, it } from 'vitest';
import {
  driverLinkOf,
  feeReceived,
  feeReminder,
  MAX_ATTEMPTS,
  money,
  nextTry,
  tripAccepted,
  tripDelivered,
  wants,
  wantsTexts,
} from './notification.rules.js';

const customer = { tripAlerts: true, textMessages: false, offers: false, general: true };
const driver = { tripUpdates: false, general: true, promotions: false };

describe('notification rules', () => {
  it('follows each app’s switches, and essential news cannot be turned off', () => {
    expect(wants('customer', 'trip', customer)).toBe(true);
    expect(wants('customer', 'promotions', customer)).toBe(false);
    expect(wants('customer', 'general', customer)).toBe(true);
    expect(wants('driver', 'trip', driver)).toBe(false);
    expect(wants('driver', 'general', driver)).toBe(true);
    expect(wants('driver', 'promotions', driver)).toBe(false);
    expect(wants('driver', 'essential', driver)).toBe(true);
    expect(wants('driver', 'essential', null)).toBe(true);
    expect(wants('customer', 'trip', null)).toBe(false);
  });

  it('texts customers only when they allow it; drivers always', () => {
    expect(wantsTexts('customer', customer)).toBe(false);
    expect(wantsTexts('customer', { ...customer, textMessages: true })).toBe(true);
    expect(wantsTexts('driver', driver)).toBe(true);
    expect(wantsTexts('driver', null)).toBe(false);
  });

  it('tries again after 30 s, 2 min, 10 min and 1 hour, then gives up', () => {
    const now = new Date('2026-12-14T08:00:00Z');
    const waits = [1, 2, 3, 4].map((n) => (nextTry(n, now)!.getTime() - now.getTime()) / 1000);
    expect(waits).toEqual([30, 120, 600, 3600]);
    expect(nextTry(MAX_ATTEMPTS, now)).toBeNull();
  });

  it('opens only screens the driver app has', () => {
    expect(driverLinkOf({ pathname: '/fees' })).toBe('/fees');
    expect(driverLinkOf({ pathname: '/trips/[id]' })).toBeNull();
    expect(driverLinkOf(null)).toBeNull();
  });

  it('writes amounts to the pesewa and days in Ghana time', () => {
    expect(money(14.7)).toBe('GH₵ 14.70');
    expect(money(15)).toBe('GH₵ 15');
    const due = new Date('2026-12-14T00:00:00Z');
    expect(
      feeReminder({ amount: 14.7, reference: 'TXD-0001', dueOn: due, late: true }),
    ).toMatchObject({
      title: 'Your TON X fees are late',
      body: 'GH₵ 14.70 was due on Mon 14 Dec. Pay it to go online again. Reference TXD-0001.',
      link: { pathname: '/fees' },
    });
    expect(feeReminder({ amount: 15, reference: 'TXD-0002', dueOn: due, late: false }).body).toBe(
      'GH₵ 15 is due on Mon 14 Dec. Reference TXD-0002.',
    );
    expect(feeReceived({ amount: 14.7, reference: 'TXD-0001' }).body).toBe(
      'We received GH₵ 14.70 for TXD-0001. Thank you.',
    );
  });

  it('says when a later booking is confirmed, or that the driver is coming now', () => {
    const later = tripAccepted({
      trip: 'TX-20510',
      driver: 'Kwame',
      truck: 'Kia Bongo',
      pickupAt: new Date('2026-12-14T08:00:00Z'),
    });
    expect(later).toMatchObject({
      title: 'Booking confirmed for 8:00 AM',
      body: 'Mon 14 Dec, Kia Bongo',
      link: { pathname: '/trips/[id]', params: { id: 'TX-20510' } },
    });
    const now = tripAccepted({
      trip: 'TX-20511',
      driver: 'Kwame',
      truck: 'Kia Bongo',
      pickupAt: null,
    });
    expect(now).toMatchObject({ title: 'Kwame is on the way', body: 'Trip TX-20511' });
    expect(tripDelivered({ trip: 'TX-20511', place: 'Tema' }).title).toBe(
      'Your goods arrived in Tema',
    );
  });
});
