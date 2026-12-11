import type { BookingStatus } from '../generated/prisma/client.js';
import { closePlan, staffCancelPlan, staffMayCancel, staffMayClose } from './staff-trip.rules.js';

const D = 'driver-1';

describe('staff cancel rules', () => {
  it.each<[BookingStatus, string | null]>([
    ['requested', null],
    ['offered', null],
    ['no_driver_found', null],
    ['accepted', D],
    ['arrived_pickup', D],
  ])('cancels from %s, put on the customer', (status, driverId) => {
    expect(staffCancelPlan({ status, driverId }, 'customer')).toEqual({
      kind: 'cancel',
      status: 'cancelled_by_customer',
      tellDriver: driverId ? 'customer_cancelled' : null,
    });
  });

  it('puts it on the driver only when a driver has the load', () => {
    expect(staffCancelPlan({ status: 'accepted', driverId: D }, 'driver')).toEqual({
      kind: 'cancel',
      status: 'cancelled_by_driver',
      tellDriver: 'trip_cancelled',
    });
    expect(staffCancelPlan({ status: 'arrived_pickup', driverId: D }, 'driver')).toMatchObject({
      kind: 'cancel',
      status: 'cancelled_by_driver',
    });
    for (const status of ['requested', 'offered', 'no_driver_found'] as const)
      expect(staffCancelPlan({ status, driverId: null }, 'driver')).toEqual({
        kind: 'refuse',
        status: 409,
        code: 'NO_DRIVER',
      });
  });

  it('refuses once the goods are loaded, delivered or the trip is finished', () => {
    const refuse = (status: BookingStatus) => staffCancelPlan({ status, driverId: D }, 'customer');
    expect(refuse('in_transit')).toMatchObject({ kind: 'refuse', code: 'LOADED' });
    expect(refuse('arrived_dropoff')).toMatchObject({ kind: 'refuse', code: 'LOADED' });
    expect(refuse('delivered')).toMatchObject({ kind: 'refuse', code: 'DELIVERED' });
    expect(refuse('completed')).toMatchObject({ kind: 'refuse', code: 'TRIP_FINISHED' });
    expect(refuse('disputed')).toMatchObject({ kind: 'refuse', code: 'TRIP_FINISHED' });
  });

  it('a cancelled booking is already done, whoever cancelled it', () => {
    for (const status of ['cancelled_by_customer', 'cancelled_by_driver'] as const)
      for (const by of ['customer', 'driver'] as const)
        expect(staffCancelPlan({ status, driverId: D }, by)).toEqual({ kind: 'already' });
  });

  it('the trip page offers cancel only where the server allows it', () => {
    expect(staffMayCancel('arrived_pickup')).toBe(true);
    expect(staffMayCancel('no_driver_found')).toBe(true);
    expect(staffMayCancel('in_transit')).toBe(false);
    expect(staffMayCancel('cancelled_by_customer')).toBe(false);
  });
});

describe('closing a trip that waits for its cash', () => {
  it('closes a delivered trip either way', () => {
    expect(closePlan('delivered', 'paid')).toEqual({ kind: 'close' });
    expect(closePlan('delivered', 'unpaid')).toEqual({ kind: 'close' });
  });

  it('a trip closed as not paid can be closed as paid later, not twice as unpaid', () => {
    expect(closePlan('disputed', 'paid')).toEqual({ kind: 'close' });
    expect(closePlan('disputed', 'unpaid')).toEqual({ kind: 'already' });
  });

  it('a completed trip is already paid', () => {
    expect(closePlan('completed', 'paid')).toEqual({ kind: 'already' });
    expect(closePlan('completed', 'unpaid')).toEqual({
      kind: 'refuse',
      status: 409,
      code: 'ALREADY_PAID',
    });
  });

  it.each<BookingStatus>([
    'requested',
    'accepted',
    'arrived_pickup',
    'in_transit',
    'arrived_dropoff',
    'cancelled_by_customer',
  ])('refuses %s: nothing was delivered', (status) => {
    expect(closePlan(status, 'paid')).toMatchObject({ kind: 'refuse', code: 'NOT_DELIVERED' });
  });

  it('the trip page offers close on delivered and unpaid trips only', () => {
    expect(staffMayClose('delivered')).toBe(true);
    expect(staffMayClose('disputed')).toBe(true);
    expect(staffMayClose('completed')).toBe(false);
    expect(staffMayClose('arrived_dropoff')).toBe(false);
  });
});
