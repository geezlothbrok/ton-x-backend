import { z } from 'zod';
import {
  CANCEL_BY,
  CANCEL_REASON_MAX,
  CLOSE_OUTCOMES,
  CLOSE_REASON_MAX,
  STAFF_REASON_MIN,
} from './staff-trip.rules.js';

/** ABooking "Cancel trip" (D-053 follow-up). */
export const staffCancelBody = z.object({
  /** Who it is put on: the customer (they asked) or the driver (they cannot do it). */
  by: z.enum(CANCEL_BY),
  /** Why; saved with the trip and in the audit log. Not shown to the customer or driver. */
  reason: z.string().trim().min(STAFF_REASON_MIN).max(CANCEL_REASON_MAX),
});
export type StaffCancelBody = z.infer<typeof staffCancelBody>;

/** ABooking "Close trip": a delivered trip waiting for its cash (D-053 follow-up). */
export const closeTripBody = z.object({
  /** `paid`: the cash was received. `unpaid`: closed as not paid (the customer owes it). */
  outcome: z.enum(CLOSE_OUTCOMES),
  /** How staff checked, or why it is not paid; saved with the trip and in the audit log. */
  reason: z.string().trim().min(STAFF_REASON_MIN).max(CLOSE_REASON_MAX),
});
export type CloseTripBody = z.infer<typeof closeTripBody>;
