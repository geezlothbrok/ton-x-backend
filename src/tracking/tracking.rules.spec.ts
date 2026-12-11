import type { BookingStatus } from '../generated/prisma/client.js';
import {
  blur,
  CAP_HOURS,
  endedAt,
  GRACE_MINUTES,
  linkEndsAt,
  roughHeading,
  showsDriver,
  showsTruck,
  stageOf,
  TOKEN_SHAPE,
} from './tracking.rules.js';

const now = new Date('2026-12-14T10:00:00Z');
const later = (min: number) => new Date(now.getTime() + min * 60_000);
const trip = (status: BookingStatus, o: Partial<Parameters<typeof stageOf>[0]> = {}) => ({
  status,
  pickupAt: null,
  searchEndsAt: later(2),
  ...o,
});

describe('tracking link rules', () => {
  it('names each stage the receiver sees', () => {
    expect(stageOf(trip('requested', { pickupAt: later(300), searchEndsAt: null }), now)).toBe(
      'booked',
    );
    expect(stageOf(trip('requested'), now)).toBe('finding_truck');
    expect(stageOf(trip('offered'), now)).toBe('finding_truck');
    expect(stageOf(trip('no_driver_found'), now)).toBe('no_truck');
    expect(stageOf(trip('accepted', { pickupAt: later(300) }), now)).toBe('booked');
    expect(stageOf(trip('accepted', { pickupAt: later(30) }), now)).toBe('to_pickup');
    expect(stageOf(trip('accepted'), now)).toBe('to_pickup');
    expect(stageOf(trip('arrived_pickup'), now)).toBe('at_pickup');
    expect(stageOf(trip('in_transit'), now)).toBe('on_the_way');
    expect(stageOf(trip('arrived_dropoff'), now)).toBe('at_dropoff');
    for (const s of ['delivered', 'completed', 'disputed'] as const)
      expect(stageOf(trip(s), now)).toBe('delivered');
    for (const s of ['cancelled_by_customer', 'cancelled_by_driver'] as const)
      expect(stageOf(trip(s), now)).toBe('cancelled');
  });

  it('shows the driver only under way, and the truck only once loaded', () => {
    expect(
      ['booked', 'finding_truck', 'delivered', 'cancelled'].some((s) => showsDriver(s as never)),
    ).toBe(false);
    expect(showsDriver('to_pickup')).toBe(true);
    expect(showsDriver('at_dropoff')).toBe(true);
    expect(showsTruck('to_pickup')).toBe(false);
    expect(showsTruck('at_pickup')).toBe(false);
    expect(showsTruck('on_the_way')).toBe(true);
    expect(showsTruck('delivered')).toBe(false);
  });

  it('ends with the trip plus the grace, and never later than the cap', () => {
    const base = { deliveredAt: null, cancelledAt: null, updatedAt: now, pickupAt: null };
    // Under way: only the cap.
    expect(linkEndsAt({ ...base, status: 'in_transit' }, now)).toEqual(later(CAP_HOURS * 60));
    // Delivered: an hour after delivery.
    expect(linkEndsAt({ ...base, status: 'completed', deliveredAt: later(20) }, now)).toEqual(
      later(20 + GRACE_MINUTES),
    );
    // Cancelled.
    expect(
      linkEndsAt({ ...base, status: 'cancelled_by_driver', cancelledAt: later(5) }, now),
    ).toEqual(later(5 + GRACE_MINUTES));
    // A later pickup moves the cap.
    expect(linkEndsAt({ ...base, status: 'requested', pickupAt: later(600) }, now)).toEqual(
      later(600 + CAP_HOURS * 60),
    );
    // No truck found: ended when the search ended.
    expect(endedAt({ ...base, status: 'no_driver_found' })).toEqual(now);
    expect(endedAt({ ...base, status: 'accepted' })).toBeNull();
  });

  it('blurs the position to about 100 m and the heading to 15°', () => {
    expect(blur(5.556812)).toBe(5.557);
    expect(blur(-0.225349)).toBe(-0.225);
    expect(roughHeading(97)).toBe(90);
    expect(roughHeading(359)).toBe(0);
    expect(roughHeading(null)).toBe(0);
  });

  it('takes only tokens of the shape it makes', () => {
    expect(TOKEN_SHAPE.test('a'.repeat(32))).toBe(true);
    expect(TOKEN_SHAPE.test('a'.repeat(31))).toBe(false);
    expect(TOKEN_SHAPE.test(`${'a'.repeat(31)}/`)).toBe(false);
  });
});
