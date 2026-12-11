/**
 * The admin customer figures (ACustomers, ACustomer; D-065 follow-up), kept apart from the
 * database so they can be tested alone. They use the definitions the other pages use:
 * - **trips**: completed trips (delivered and the cash confirmed), as the Drivers pages count
 *   a driver's trips; the trip list itself shows every booking, as Bookings does;
 * - **spent**: what the customer paid on those trips (each trip's total: the fare with any
 *   waiting fee, less promos and staff discounts);
 * - **rating**: the stars drivers gave the customer, with hidden reviews left out (D-060),
 *   to one decimal like the driver score.
 */
import type { BookingStatus } from '../generated/prisma/client.js';
import { scoreOf } from '../money/score.rules.js';
import { toCedis } from '../pricing/money.js';

/** A trip that counts in "Trips", "Spent", "Since" and "Last trip". */
export const COUNTED_TRIP: BookingStatus = 'completed';

/** Cancelled by the customer, the driver or staff (staff cancels use one of the two). */
export const CANCELLED_TRIP: readonly BookingStatus[] = [
  'cancelled_by_customer',
  'cancelled_by_driver',
];

export const isCancelledTrip = (s: BookingStatus) => CANCELLED_TRIP.includes(s);

/** The trip list shows 20 at a time by default (ACustomer "Show more"). */
export const TRIP_ROWS = 20;

/** "Score from drivers": 0 with no ratings (the page shows "New"). */
export const customerRating = (avg: number | null, count: number) => ({
  score: count > 0 ? (scoreOf(avg) ?? 0) : 0,
  count,
});

/** A row's fare in cedis: 0 when cancelled (nothing was paid), as on Bookings. */
export const rowFare = (status: BookingStatus, totalP: number) =>
  isCancelledTrip(status) ? 0 : toCedis(totalP);
