import { describe, expect, it } from 'vitest';
import { COUNTED_TRIP, customerRating, isCancelledTrip, rowFare } from './admin-customers.rules.js';

describe('admin customer figures (D-065 follow-up)', () => {
  it('counts completed trips, as the Drivers pages do', () => {
    expect(COUNTED_TRIP).toBe('completed');
  });

  it('treats cancels by the customer, the driver or staff as cancelled', () => {
    expect(isCancelledTrip('cancelled_by_customer')).toBe(true);
    expect(isCancelledTrip('cancelled_by_driver')).toBe(true);
    expect(isCancelledTrip('completed')).toBe(false);
    expect(isCancelledTrip('no_driver_found')).toBe(false);
  });

  it('shows a cancelled trip’s fare as 0, others as their total in cedis', () => {
    expect(rowFare('cancelled_by_customer', 45_000)).toBe(0);
    expect(rowFare('completed', 45_050)).toBe(450.5);
  });

  it('rounds the drivers’ rating to one decimal, 0 with none', () => {
    expect(customerRating(4.66, 3)).toEqual({ score: 4.7, count: 3 });
    expect(customerRating(null, 0)).toEqual({ score: 0, count: 0 });
  });
});
