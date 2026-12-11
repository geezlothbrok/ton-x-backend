import { z } from 'zod';
import { PERIODS } from './reports.rules.js';

/** AReports. */
export const report = z.object({
  period: z.enum(PERIODS),
  /** Midnight (Ghana time = UTC) of the first day. */
  from: z.iso.datetime(),
  /** When the figures were counted. */
  to: z.iso.datetime(),
  /** Bookings made in the period (as the Overview and Bookings count them), by truck group. */
  byCategory: z.array(
    z.object({
      category: z.enum(['light', 'cargo', 'towing', 'container']),
      label: z.string(),
      bookings: z.number().int(),
    }),
  ),
  /** Bookings the customer cancelled in the period, by the reason they chose; most first. */
  cancelReasons: z.array(z.object({ reason: z.string(), count: z.number().int() })),
  /**
   * Delivered trips booked in the period by pickup area and drop-off area, busiest five.
   * `averageFare` is the customer's total in cedis; `averageWaitMin` is from booking to the
   * driver at the pickup, for trips booked for now (0 when there are none), as the Overview.
   */
  routes: z.array(
    z.object({
      route: z.string(),
      trips: z.number().int(),
      averageFare: z.number(),
      averageWaitMin: z.number().int(),
    }),
  ),
});
