import { z } from 'zod';
import { latLng } from '../maps/geo.js';

/** Stops between pickup and drop-off (CRoute "Add a stop", up to 3). */
export const MAX_STOPS = 3;
/** Loading helpers (CGoods, up to 4). */
export const MAX_HELPERS = 4;

/** CGoods "What are you moving?" and "Rough weight". */
export const goodsKind = z.enum([
  'spare-parts',
  'furniture',
  'food',
  'building',
  'vehicle',
  'container',
]);
export const weightBand = z.enum(['under-1t', '1-5t', 'over-5t']);

export const quoteBody = z.object({
  pickup: latLng,
  dropoff: latLng,
  stops: z.array(latLng).max(MAX_STOPS).default([]),
  helpers: z.number().int().min(0).max(MAX_HELPERS).default(0),
  /** Once chosen (CGoods), so trucks that cannot carry them are marked (Spec §18). */
  goods: z.object({ kind: goodsKind, weight: weightBand }).optional(),
});
export type QuoteBody = z.infer<typeof quoteBody>;

const fare = z.object({
  /** What the customer pays, in whole cedis. */
  total: z.number(),
  baseFare: z.number(),
  distanceFare: z.number(),
  helpersFare: z.number(),
  /** Spec §18: a truck of this type can take this journey now. Not eligible = not bookable. */
  eligible: z.boolean(),
  /** Why not, in words the app shows: too far, goods it cannot carry, too heavy, none free. */
  reason: z.enum(['too_far', 'goods', 'too_heavy', 'none']).optional(),
});

export const quoteView = z.object({
  /** Booking with this id keeps these prices until `expiresAt` (D-049). */
  quoteId: z.string(),
  expiresAt: z.iso.datetime(),
  /** Road distance in whole km (at least 1); the distance fare is per km of this. */
  distanceKm: z.number().int(),
  durationMin: z.number().int(),
  /** True while the development stand-in guesses road distances. */
  estimate: z.boolean(),
  /**
   * The road line from the pickup through the stops to the drop-off, Google's encoded
   * polyline (precision 5), for the price screen's map (D-076). Left out with the estimate
   * or when Google did not answer: the app then draws straight lines between the points.
   */
  routePolyline: z.string().optional(),
  /** Fare per truck type id, for every type customers can book now. */
  prices: z.record(z.string(), fare),
  /**
   * Money off from staff (D-033), all of it used on the next booking without a promo code,
   * up to the fare: the total to send is the fare less the smaller of the two. With a code it
   * waits for a later trip.
   */
  discount: z.object({ amount: z.number(), label: z.string() }).optional(),
  /**
   * Late cancel fees from the customer's earlier trips, in cedis (D-096): added to the
   * total to send, and to the cash of the next trip that starts.
   */
  lateFee: z.number().optional(),
});
