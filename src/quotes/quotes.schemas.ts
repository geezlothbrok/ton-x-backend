import { z } from 'zod';
import { latLng } from '../maps/geo.js';

/** Stops between pickup and drop-off (CRoute "Add a stop", up to 3). */
export const MAX_STOPS = 3;
/** Loading helpers (CGoods, up to 4). */
export const MAX_HELPERS = 4;

export const quoteBody = z.object({
  pickup: latLng,
  dropoff: latLng,
  stops: z.array(latLng).max(MAX_STOPS).default([]),
  helpers: z.number().int().min(0).max(MAX_HELPERS).default(0),
});
export type QuoteBody = z.infer<typeof quoteBody>;

const fare = z.object({
  /** What the customer pays, in whole cedis. */
  total: z.number(),
  baseFare: z.number(),
  distanceFare: z.number(),
  helpersFare: z.number(),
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
  /** Fare per truck type id, for every type customers can book now. */
  prices: z.record(z.string(), fare),
});
