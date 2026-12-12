import { z } from 'zod';

const customerType = z.enum(['person', 'business']);

export const customerRow = z.object({
  id: z.uuid(),
  name: z.string(),
  type: customerType,
  phone: z.string(),
  /** Completed trips. */
  trips: z.number().int(),
  /** Cedis paid on completed trips. */
  spent: z.number(),
  /** Booking time of the newest completed trip. */
  lastTripAt: z.iso.datetime().optional(),
  blocked: z.boolean(),
});
export const customerList = z.object({ rows: z.array(customerRow), total: z.number().int() });

/**
 * ACustomer. Trips: every booking, newest first (`tripLimit` at a time); "Trips" counts the
 * completed ones. Spent: the totals of completed trips. Rating: the drivers' stars.
 */
export const customerDetail = z.object({
  id: z.uuid(),
  name: z.string(),
  type: customerType,
  phone: z.string(),
  trips: z.object({
    rows: z.array(
      z.object({
        id: z.string(),
        route: z.string(),
        truck: z.string(),
        createdAt: z.iso.datetime(),
        fare: z.number(),
        cancelled: z.boolean(),
      }),
    ),
    /** Every booking, for "Showing 20 of …". */
    total: z.number().int(),
    cancelled: z.number().int(),
    /** Completed trips: the "Trips" figure, as the customer list counts them. */
    completed: z.number().int(),
  }),
  spent: z.number(),
  firstTripAt: z.iso.datetime().optional(),
  /** Open discounts: money off the next trip (D-033). */
  discounts: z.array(z.object({ id: z.string(), amount: z.number(), label: z.string() })),
  /**
   * D-096: late cancel fees still owed, oldest first. The customer's next trip that starts
   * collects them all; staff can remove one.
   */
  lateFees: z.array(
    z.object({ id: z.string(), amount: z.number(), trip: z.string(), at: z.iso.datetime() }),
  ),
  rating: z.object({ score: z.number(), count: z.number().int() }),
  /** Most off one trip, all discounts together (cedis). */
  maxDiscount: z.number(),
  block: z
    .object({
      length: z.enum(['7d', '30d', 'review']),
      until: z.iso.datetime().nullable(),
      reason: z.string(),
      by: z.string(),
      at: z.iso.datetime(),
    })
    .optional(),
});
