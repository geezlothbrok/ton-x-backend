import { personName } from '../complaints/people.js';
import type { BookingStatus } from '../generated/prisma/client.js';
import { givenBackOnDelete, onTripForDeletion } from './deletion.rules.js';
import { FORMER_DRIVER, tripDriverName } from './views.js';

describe('deleting a driver account', () => {
  it('goes ahead with only finished trips, cancelled loads and loads not reached yet', () => {
    const fine: BookingStatus[] = [
      'completed',
      'disputed',
      'cancelled_by_customer',
      'cancelled_by_driver',
      'accepted',
    ];
    expect(fine.filter(onTripForDeletion)).toEqual([]);
  });

  it('is refused from arriving at the pickup until the cash is confirmed', () => {
    const driving: BookingStatus[] = [
      'arrived_pickup',
      'in_transit',
      'arrived_dropoff',
      'delivered',
    ];
    expect(driving.every(onTripForDeletion)).toBe(true);
  });

  it('gives back only the loads not reached yet', () => {
    expect(givenBackOnDelete('accepted')).toBe(true);
    expect(givenBackOnDelete('completed')).toBe(false);
  });
});

describe("a trip's driver name", () => {
  it('is the name while the driver account exists', () => {
    expect(tripDriverName({ driver: { fullName: 'Kofi Mensah' } })).toBe('Kofi Mensah');
    expect(tripDriverName({ driver: { fullName: null } }, 'Your driver')).toBe('Your driver');
  });

  it('is "Former driver" once the driver account is deleted', () => {
    expect(tripDriverName({ driver: null })).toBe(FORMER_DRIVER);
    expect(FORMER_DRIVER).toBe('Former driver');
  });

  it('is the fallback when the trip has no driver', () => {
    expect(tripDriverName(null)).toBe('Driver');
    expect(tripDriverName(undefined, 'Your driver')).toBe('Your driver');
  });
});

describe('a former driver on complaint and review pages', () => {
  it('is "Former driver" when the person is left without a driver profile', () => {
    expect(personName({ customer: null, driver: null }, 'driver')).toBe(FORMER_DRIVER);
    expect(personName({ customer: null, driver: { fullName: 'Kofi' } }, 'driver')).toBe('Kofi');
    expect(personName(null, 'driver')).toBe('Driver');
  });
});
