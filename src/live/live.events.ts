import { z } from 'zod';

/**
 * The live channel's events (Phase 4 step 5, D-054). Socket.IO on `/api/v1/live`, WebSocket
 * only. The server only sends; anything a client sends is ignored.
 *
 * Every event is an envelope `{ v, id, at, data }`:
 * - `v` is the protocol version. A change that would break an app gets a new version and
 *   the old one keeps being sent until those apps are gone (the client says its version in
 *   the handshake; an unknown one is refused with `UPDATE_REQUIRED`).
 * - `id` is unique per change, so an app can drop the same news arriving twice (and, from
 *   Phase 5, the same news arriving by push and by the live channel; D-039).
 *
 * Events say *what changed*, not the new state: apps fetch the screen's data again from
 * the REST API, which already decides who may see what. The only exception is the truck's
 * position, which moves too often for that; it carries the point itself.
 */
export const LIVE_PROTOCOL = 1;
export const LIVE_PATH = '/api/v1/live';

const trip = z.string().describe('Trip number, e.g. TX-20509');
const point = {
  lat: z.number(),
  lng: z.number(),
  heading: z.number().int(),
  at: z.iso.datetime().describe('When the server received the position'),
};

export const liveData = {
  /** Sent once after connecting. */
  hello: z.object({ serverTime: z.iso.datetime() }),
  /** A trip or booking changed (any step, cancel, driver change). Customer, driver, staff. */
  'trip.changed': z.object({
    trip,
    event: z.string().describe('What happened, e.g. arrived_pickup (booking event kind)'),
  }),
  /** The truck moved, for the customer of a trip under way. */
  'trip.position': z.object({ trip, ...point }),
  /** A new load offer for this driver. */
  'offer.new': z.object({ offerId: z.string() }),
  /** This driver's offer was answered, ran out or was withdrawn. */
  'offer.ended': z.object({
    offerId: z.string(),
    status: z.enum(['accepted', 'declined', 'expired', 'withdrawn']),
  }),
  /** A new message in a trip's chat (both people, including the sender's other devices). */
  'chat.message': z.object({ trip }),
  /** A truck on the live map moved (staff with "See the live map"). */
  'fleet.position': z.object({ driverId: z.string(), ...point }),
  /** A driver went online or offline (staff with "See the live map"). */
  'fleet.changed': z.object({ driverId: z.string(), online: z.boolean() }),
  /**
   * A new notification for this person in this app (D-056). `id` is the notification's id;
   * a push for it carries the same event id, so the app shows it once.
   */
  'notification.new': z.object({
    id: z.string(),
    kind: z.enum([
      'trip_accepted',
      'trip_delivered',
      'fee_reminder',
      'fee_received',
      'staff_message',
    ]),
  }),
  /**
   * A new complaint came in (staff with "See complaints"). Ids only: the desk fetches the
   * complaint over REST, which decides what each person may see.
   */
  'complaint.new': z.object({ complaintId: z.string() }),
  /** The person who complained (or the one it is about) wrote on a complaint. */
  'complaint.message': z.object({ complaintId: z.string() }),
  /** A person wrote in their support chat (staff with "See support requests"). */
  'support.message': z.object({ requestId: z.string() }),
  /** News may have been missed (the server lost its feed for a moment): fetch again. */
  resync: z.object({}),
  /** The connection is about to close: `expired` (get a fresh token), `signed_out`. */
  'session.ended': z.object({ reason: z.enum(['expired', 'signed_out']) }),
} as const;

export type LiveType = keyof typeof liveData;
export type LiveDataOf<T extends LiveType> = z.infer<(typeof liveData)[T]>;

const envelopeOf = <T extends z.ZodType>(data: T) =>
  z.object({
    v: z.literal(LIVE_PROTOCOL),
    id: z.string(),
    at: z.iso.datetime(),
    data,
  });

/** Every event's envelope by name, for the API description (`LiveEvents` in the client). */
export const liveEvents = z.object({
  hello: envelopeOf(liveData.hello),
  'trip.changed': envelopeOf(liveData['trip.changed']),
  'trip.position': envelopeOf(liveData['trip.position']),
  'offer.new': envelopeOf(liveData['offer.new']),
  'offer.ended': envelopeOf(liveData['offer.ended']),
  'chat.message': envelopeOf(liveData['chat.message']),
  'fleet.position': envelopeOf(liveData['fleet.position']),
  'fleet.changed': envelopeOf(liveData['fleet.changed']),
  'notification.new': envelopeOf(liveData['notification.new']),
  'complaint.new': envelopeOf(liveData['complaint.new']),
  'complaint.message': envelopeOf(liveData['complaint.message']),
  'support.message': envelopeOf(liveData['support.message']),
  resync: envelopeOf(liveData.resync),
  'session.ended': envelopeOf(liveData['session.ended']),
} satisfies Record<LiveType, z.ZodType>);

/** Codes a connection can be refused with (the client reads `err.data.code`). */
export const LIVE_REFUSALS = [
  'NOT_SIGNED_IN',
  'BAD_ORIGIN',
  'UPDATE_REQUIRED',
  'TOO_MANY_CONNECTIONS',
  'UNAVAILABLE',
] as const;
export type LiveRefusal = (typeof LIVE_REFUSALS)[number];
