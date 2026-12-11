/**
 * Staff tools on the trip page (D-053 follow-ups): cancelling a booking or trip, and closing
 * a delivered trip that waits for its cash. Kept apart from the database so they can be
 * tested alone; the services lock the booking and apply what these rules decide.
 */
import type { BookingStatus } from '../generated/prisma/client.js';

/**
 * Who a staff cancel is put on. D-006 has two cancelled states, so staff choose one:
 * - `customer`: the customer asked (by phone or chat), or the booking cannot go ahead on
 *   their side; the driver hears "Ama cancelled the trip" (`customer_cancelled`).
 * - `driver`: the driver or truck cannot do it and the customer does not want another
 *   driver (otherwise staff use "Change driver"); needs a driver on the trip.
 * Neither counts against the driver's score: that counts the driver's own cancels.
 */
export const CANCEL_BY = ['customer', 'driver'] as const;
export type CancelBy = (typeof CANCEL_BY)[number];

/** How a delivered trip is closed: the cash was received, or it was not paid. */
export const CLOSE_OUTCOMES = ['paid', 'unpaid'] as const;
export type CloseOutcome = (typeof CLOSE_OUTCOMES)[number];

/** The cancel reason code a staff cancel saves; Reports show it as "Cancelled by our team". */
export const STAFF_CANCEL_CODE = 'by_staff';

/** A reason is required: at least this many letters. */
export const STAFF_REASON_MIN = 3;
/** Saved as the cancel text (the database allows 300). */
export const CANCEL_REASON_MAX = 300;
/** Saved as how the cash was checked (the database allows 200). */
export const CLOSE_REASON_MAX = 200;

const CANCELLED: readonly BookingStatus[] = ['cancelled_by_customer', 'cancelled_by_driver'];

/**
 * States staff can cancel from: searching (also a later booking waiting for its search and
 * "No driver found"), an offer out (withdrawn), a driver on the way, and the truck at the
 * pickup. Once the PIN is in, the goods are on the truck: see `staffCancelPlan`.
 */
export const STAFF_CANCELLABLE: readonly BookingStatus[] = [
  'requested',
  'offered',
  'no_driver_found',
  'accepted',
  'arrived_pickup',
];

export type StaffCancelPlan =
  | {
      kind: 'cancel';
      status: 'cancelled_by_customer' | 'cancelled_by_driver';
      /** What the driver who had the load hears, if anyone had it. */
      tellDriver: 'customer_cancelled' | 'trip_cancelled' | null;
    }
  /** Already cancelled: nothing to do (sending it twice is safe). */
  | { kind: 'already' }
  | { kind: 'refuse'; status: 409; code: StaffCancelRefusal };

export type StaffCancelRefusal =
  /** Loaded (in transit or at the drop-off): deliver, then close the trip. */
  | 'LOADED'
  /** Delivered and waiting for the cash: close the trip instead. */
  | 'DELIVERED'
  /** Completed or closed as not paid. */
  | 'TRIP_FINISHED'
  /** Put on the driver, but no driver has the load. */
  | 'NO_DRIVER';

/**
 * What a staff cancel does in each state. After loading it is refused: the goods are on
 * the truck, so "cancelled" would leave them with the driver and no record of where they
 * went, and no rule says what part of the fare a half trip costs. Staff let the driver
 * deliver (or take the goods back as a new booking), then close the trip as paid or not.
 */
export function staffCancelPlan(
  b: { status: BookingStatus; driverId: string | null },
  by: CancelBy,
): StaffCancelPlan {
  if (CANCELLED.includes(b.status)) return { kind: 'already' };
  if (b.status === 'in_transit' || b.status === 'arrived_dropoff')
    return { kind: 'refuse', status: 409, code: 'LOADED' };
  if (b.status === 'delivered') return { kind: 'refuse', status: 409, code: 'DELIVERED' };
  if (!STAFF_CANCELLABLE.includes(b.status))
    return { kind: 'refuse', status: 409, code: 'TRIP_FINISHED' };
  if (by === 'driver' && !b.driverId) return { kind: 'refuse', status: 409, code: 'NO_DRIVER' };
  return {
    kind: 'cancel',
    status: by === 'customer' ? 'cancelled_by_customer' : 'cancelled_by_driver',
    tellDriver: b.driverId ? (by === 'customer' ? 'customer_cancelled' : 'trip_cancelled') : null,
  };
}

/** Whether the trip page offers "Cancel trip" (the server checks again). */
export const staffMayCancel = (status: BookingStatus) => STAFF_CANCELLABLE.includes(status);

export type ClosePlan =
  | { kind: 'close' }
  /** Already closed this way (the driver confirmed the cash, or staff closed it before). */
  | { kind: 'already' }
  | { kind: 'refuse'; status: 409; code: 'NOT_DELIVERED' | 'ALREADY_PAID' };

/**
 * Closing a trip that waits for its cash (D-053: until then the driver stays busy).
 * - A delivered trip closes either way.
 * - A trip closed as not paid can still be closed as paid when the customer pays later.
 * - A completed trip is paid: closing it as paid again changes nothing; as not paid is
 *   refused (a cash refund is "Adjust money").
 * - Anything not delivered yet is refused.
 */
export function closePlan(status: BookingStatus, outcome: CloseOutcome): ClosePlan {
  if (status === 'delivered') return { kind: 'close' };
  if (status === 'disputed') return outcome === 'paid' ? { kind: 'close' } : { kind: 'already' };
  if (status === 'completed')
    return outcome === 'paid'
      ? { kind: 'already' }
      : { kind: 'refuse', status: 409, code: 'ALREADY_PAID' };
  return { kind: 'refuse', status: 409, code: 'NOT_DELIVERED' };
}

/** Whether the trip page offers "Close trip": delivered and waiting, or closed as not paid. */
export const staffMayClose = (status: BookingStatus) =>
  status === 'delivered' || status === 'disputed';
