import { describe, expect, it } from 'vitest';
import {
  cashRefund,
  driverBlocked,
  driverLinkOf,
  driverUnblocked,
  feeLowered,
  localPhone,
  pushSlotOf,
  pushStyleOf,
  TOPIC_OF,
  tripUnpaid,
  wants,
} from './notification.rules.js';

const on = { sound: true, vibration: true };
const allOff = { tripUpdates: false, general: false, promotions: false };
const customerOff = { tripAlerts: false, textMessages: false, offers: false, general: false };

/** The notifications added after D-070: blocks, money changes and a trip closed as not paid. */
describe('notification rules: blocks, money changes, not paid', () => {
  it('always sends them: they are about the person’s account or money', () => {
    for (const k of ['driver_blocked', 'driver_unblocked', 'fee_lowered'] as const) {
      expect(TOPIC_OF[k]).toBe('essential');
      expect(wants('driver', TOPIC_OF[k], allOff)).toBe(true);
    }
    for (const k of ['cash_refund', 'trip_unpaid'] as const) {
      expect(TOPIC_OF[k]).toBe('essential');
      expect(wants('customer', TOPIC_OF[k], customerOff)).toBe(true);
    }
  });

  it('tells a driver how long a block lasts, never why, and opens the block screen', () => {
    const until = new Date('2026-12-18T09:30:00Z');
    const d = driverBlocked({ until, days: 7 });
    expect(d).toMatchObject({
      kind: 'driver_blocked',
      title: 'You cannot take loads for now',
      body: 'Our team blocked your account for 7 days, until Fri 18 Dec. Open TON X to see why or to ask for a review.',
      link: { pathname: '/blocked' },
    });
    expect(driverBlocked({ until: null, days: null }).body).toBe(
      'Our team blocked your account until they review it. Open TON X to see why or to ask for a review.',
    );
    expect(driverLinkOf(d.link)).toBe('/blocked');
    expect(driverUnblocked()).toMatchObject({
      kind: 'driver_unblocked',
      title: 'You can take loads again',
      link: { pathname: '/' },
    });
  });

  it('tells the driver about a lower fee, with the trip, and opens Fees', () => {
    expect(feeLowered({ trip: 'TX-20512', amount: 12.5 })).toEqual({
      kind: 'fee_lowered',
      title: 'Lower fee on trip TX-20512',
      body: 'Our team took GH₵ 12.50 off the TON X fee you owe for trip TX-20512. Your fees show the new amount.',
      icon: 'cash',
      link: { pathname: '/fees' },
      trip: 'TX-20512',
    });
  });

  it('tells the customer about a cash refund and opens the past trip', () => {
    expect(cashRefund({ trip: 'TX-20512', amount: 50 })).toMatchObject({
      kind: 'cash_refund',
      title: 'Cash refund of GH₵ 50',
      body: 'For trip TX-20512. You can collect it at the TON X office. Ask TON X support if you have questions.',
      link: { pathname: '/trips/[id]', params: { id: 'TX-20512' } },
    });
  });

  it('says what a not-paid trip owes and how to sort it out, with the support phone if set', () => {
    const withPhone = tripUnpaid({ trip: 'TX-20512', amount: 350, supportPhone: '+233241234567' });
    expect(withPhone).toMatchObject({
      kind: 'trip_unpaid',
      title: 'Trip TX-20512 is not paid yet',
      body: 'Our records show GH₵ 350 still to pay for this trip. Please call TON X support on 024 123 4567 to pay it, or to tell us if this is a mistake.',
      link: { pathname: '/help/chat' },
      trip: 'TX-20512',
    });
    expect(tripUnpaid({ trip: 'TX-1', amount: 80.5, supportPhone: null }).body).toBe(
      'Our records show GH₵ 80.50 still to pay for this trip. Please message TON X support in Help to pay it, or to tell us if this is a mistake.',
    );
  });

  it('writes Ghana numbers as people do', () => {
    expect(localPhone('+233241234567')).toBe('024 123 4567');
    expect(localPhone('+447700900123')).toBe('+447700900123');
  });

  it('uses channels each app has, and the trip slot for a not-paid trip', () => {
    expect(pushStyleOf('driver_blocked', on).channelId).toBe('account');
    expect(pushStyleOf('driver_unblocked', on).channelId).toBe('account');
    expect(pushStyleOf('fee_lowered', on).channelId).toBe('account');
    expect(pushStyleOf('cash_refund', on).channelId).toBe('messages');
    expect(pushStyleOf('trip_unpaid', on).channelId).toBe('trip_updates');
    expect(pushSlotOf('trip_unpaid', 'TX-9', 'trip_unpaid:e1')).toMatchObject({
      collapseId: 'trip-TX-9',
    });
    // A lower fee keeps its own notification; it does not replace the trip's last step.
    expect(pushSlotOf('fee_lowered', 'TX-9', 'fee_lowered:a1')).toEqual({
      collapseId: 'fee_lowered:a1',
    });
  });
});
