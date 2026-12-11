import { z } from 'zod';
import { TRACKING_STAGES } from './tracking.rules.js';

const latLng = z.object({ lat: z.number(), lng: z.number() });

/** The customer's tracking link (CShare "Live tracking link"). */
export const trackingLinkView = z.object({
  /** Goes after the tracking page's address: `<page>/<token>`. */
  token: z.string(),
  /** The link as the server's TRACKING_URL makes it (the receiver's text uses it). */
  url: z.string(),
  /** It stops working by then: an hour after delivery or a cancel, or a 72-hour cap. */
  expiresAt: z.iso.datetime(),
});

/**
 * The public tracking page (no sign-in). Only what the receiver needs: no phone numbers,
 * PIN, prices, or the customer's name or address.
 */
export const publicTrackingView = z.object({
  trip: z.string(),
  stage: z.enum(TRACKING_STAGES),
  /** The pickup's area only ("Abossey Okai"), not its address. */
  from: z.string(),
  /** The drop-off: the receiver's own place. */
  to: z.object({ name: z.string(), area: z.string(), at: latLng }),
  truckType: z.string(),
  /** While the trip is under way (to the pickup up to the drop-off). */
  driver: z.object({ firstName: z.string(), plate: z.string() }).optional(),
  /** Once the goods are loaded: about 100 m off, and when the phone last sent it. */
  truck: z
    .object({
      at: latLng,
      heading: z.number(),
      updatedAt: z.iso.datetime(),
      /** No position for over 2 minutes. */
      signalLost: z.boolean(),
    })
    .optional(),
  /** Minutes to the drop-off while the goods are on the way. */
  etaMin: z.number().int().optional(),
  /** Booked for later: when the truck should be at the pickup. */
  pickupAt: z.iso.datetime().optional(),
  /** When each stage was reached, in order. */
  steps: z.array(
    z.object({
      stage: z.enum(['booked', 'to_pickup', 'at_pickup', 'on_the_way', 'at_dropoff', 'delivered']),
      at: z.iso.datetime(),
    }),
  ),
  expiresAt: z.iso.datetime(),
});
