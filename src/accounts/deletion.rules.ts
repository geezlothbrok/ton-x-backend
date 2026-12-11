import type { BookingStatus } from '../generated/prisma/client.js';

/**
 * What a driver's trips mean for "Delete account" (D-051, D-055 item 11).
 *
 * - Finished trips (completed, or closed by staff as not paid) stay theirs: the booking keeps
 *   the person's `users` row for the records and the customer's history.
 * - Cancelled loads forget the driver (the events and audit log keep who it was).
 * - A load taken but not reached yet goes back to other drivers.
 * - Anything from arriving at the pickup until the cash is confirmed refuses the deletion.
 */
export const FINISHED_FOR_DRIVER = ['completed', 'disputed'] as const satisfies BookingStatus[];
export const CANCELLED_LOADS = [
  'cancelled_by_customer',
  'cancelled_by_driver',
] as const satisfies BookingStatus[];

/** A load the driver gives back when they delete their account. */
export const givenBackOnDelete = (status: BookingStatus) => status === 'accepted';

/** The driver is on this trip: the account cannot be deleted (`ON_TRIP`). */
export function onTripForDeletion(status: BookingStatus): boolean {
  return (
    !(FINISHED_FOR_DRIVER as readonly BookingStatus[]).includes(status) &&
    !(CANCELLED_LOADS as readonly BookingStatus[]).includes(status) &&
    !givenBackOnDelete(status)
  );
}
