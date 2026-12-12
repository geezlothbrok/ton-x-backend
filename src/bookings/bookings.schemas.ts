import { z } from 'zod';
import { latLng } from '../maps/geo.js';
import { goodsKind, MAX_HELPERS, MAX_STOPS, weightBand } from '../quotes/quotes.schemas.js';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** A place as the app chose it (search result, pin or saved place). */
export const placeIn = z.object({
  id: z.string().max(100),
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().trim().max(200),
  area: z.string().trim().max(80).optional(),
  coord: latLng,
  kind: z.enum(['home', 'work', 'shop', 'warehouse', 'saved', 'recent', 'search']).optional(),
  /** Directions for the driver. */
  note: z.string().trim().max(200).optional(),
});
export type PlaceIn = z.infer<typeof placeIn>;

/** "Now", or a day and time for a later pickup (CSchedule; Ghana time = UTC). */
export const whenIn = z.object({
  mode: z.enum(['now', 'later']),
  day: ymd.optional(),
  time: hhmm.optional(),
});

export const createBookingBody = z.object({
  /** The quote whose prices the booking keeps (15 minutes, D-049). */
  quoteId: z.string().min(1).max(40),
  truckTypeId: z.uuid(),
  pickup: placeIn,
  dropoff: placeIn,
  stops: z.array(placeIn).max(MAX_STOPS).default([]),
  goods: z.object({
    kind: goodsKind,
    weight: weightBand,
    helpers: z.number().int().min(0).max(MAX_HELPERS),
    note: z.string().trim().max(300).default(''),
    /** Photos of the load are sent later (step 4); only the count is known now. */
    photoCount: z.number().int().min(0).max(6).default(0),
  }),
  when: whenIn,
  promoCode: z.string().trim().max(20).optional(),
  /**
   * The total the customer saw, in cedis, with any late cancel fee from earlier trips
   * (D-096); a different server total answers PRICE_CHANGED.
   */
  quotedTotal: z.number().min(0),
});
export type CreateBookingBody = z.infer<typeof createBookingBody>;

export const cancelBody = z.object({
  /**
   * After the driver reached the pickup: the late cancel fee the customer agreed to, in
   * cedis (WCancel, D-096). A different fee answers `409 LATE_FEE {fee}`.
   */
  acceptFee: z.number().min(0).max(10_000).optional(),
  reason: z
    .object({
      code: z.string().regex(/^[a-z_]{2,40}$/),
      text: z.string().trim().max(300).optional(),
    })
    .optional(),
});
export type CancelBody = z.infer<typeof cancelBody>;

export const rescheduleBody = z.object({ when: z.object({ day: ymd, time: hhmm }) });

export const idempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

export const tripsQuery = z.object({ scope: z.enum(['active', 'past']) });

export const adminBookingsQuery = z.object({
  status: z
    .enum(['all', 'no_driver', 'scheduled', 'to_pickup', 'on_the_way', 'delivered', 'cancelled'])
    .default('all'),
  period: z.enum(['today', '7d', 'month']).default('7d'),
  q: z.string().trim().max(80).default(''),
  money: z.enum(['waiting']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type AdminBookingsQuery = z.infer<typeof adminBookingsQuery>;
