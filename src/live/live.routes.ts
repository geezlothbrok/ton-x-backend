import { tripNumber } from '../bookings/trip-number.js';
import type { NotificationKind } from '../generated/prisma/client.js';
import { eventIdOf, PUSH_ONLY } from '../notifications/notification.rules.js';
import type { LiveDataOf, LiveType } from './live.events.js';

/**
 * Who hears about each committed change (D-054). Pure, so it is tested without sockets.
 *
 * Rooms: `customer:<user>` and `driver:<user>` (one per signed-in app, so a person who is
 * both only gets each side's news in that app), `staff:bookings` (staff who may see
 * bookings), `staff:live` (staff who may see the live map).
 */

/** What the database trigger `live_notify()` sends (see the migration). */
export type LiveNotice =
  | {
      t: 'booking';
      id: string;
      b: string;
      k: string;
      /** The driver who did it (cancel, give back), who may no longer be on the booking. */
      actor?: string | null;
      /** The previous driver when staff changed the driver. */
      from?: string | null;
    }
  | { t: 'offer'; id: string; b: string; d: string; s: string }
  | { t: 'chat'; id: string; b: string }
  | {
      t: 'pos';
      d: string;
      on: boolean;
      was: boolean;
      lat: number | null;
      lng: number | null;
      h: number | null;
      at: string | null;
    }
  | { t: 'note'; id: string; u: string; a: string; k: string }
  | { t: 'session'; s: string };

export interface Delivery<T extends LiveType = LiveType> {
  rooms: string[];
  type: T;
  id: string;
  data: LiveDataOf<T>;
}

export interface LiveLookup {
  /** The booking's number, customer and current driver, or null when it is gone. */
  parties(bookingId: string): Promise<{
    number: number;
    customerId: string;
    driverId: string | null;
  } | null>;
  /** The trip this driver is driving now (to the pickup or the drop-off), if any. */
  currentTrip(driverId: string): Promise<{ number: number; customerId: string } | null>;
}

const ENDED_OFFER = new Set(['accepted', 'declined', 'expired', 'withdrawn']);

const iso = (at: string | null) => new Date(at ?? Date.now()).toISOString();

export async function deliveriesFor(n: LiveNotice, look: LiveLookup): Promise<Delivery[]> {
  switch (n.t) {
    case 'booking': {
      const p = await look.parties(n.b);
      if (!p) return [];
      const drivers = new Set([p.driverId, n.actor, n.from].filter((d): d is string => !!d));
      const d: Delivery<'trip.changed'> = {
        rooms: [
          `customer:${p.customerId}`,
          ...[...drivers].map((id) => `driver:${id}`),
          'staff:bookings',
        ],
        type: 'trip.changed',
        id: `booking_event:${n.id}`,
        data: { trip: tripNumber(p.number), event: n.k },
      };
      return [d];
    }
    case 'offer': {
      if (n.s === 'pending') {
        const d: Delivery<'offer.new'> = {
          rooms: [`driver:${n.d}`],
          type: 'offer.new',
          id: `offer:${n.id}`,
          data: { offerId: n.id },
        };
        return [d];
      }
      if (!ENDED_OFFER.has(n.s)) return [];
      const d: Delivery<'offer.ended'> = {
        rooms: [`driver:${n.d}`],
        type: 'offer.ended',
        id: `offer:${n.id}:${n.s}`,
        data: { offerId: n.id, status: n.s as LiveDataOf<'offer.ended'>['status'] },
      };
      return [d];
    }
    case 'chat': {
      const p = await look.parties(n.b);
      if (!p) return [];
      const d: Delivery<'chat.message'> = {
        rooms: [`customer:${p.customerId}`, ...(p.driverId ? [`driver:${p.driverId}`] : [])],
        type: 'chat.message',
        id: `chat:${n.id}`,
        data: { trip: tripNumber(p.number) },
      };
      return [d];
    }
    case 'pos': {
      const out: Delivery[] = [];
      if (n.on !== n.was) {
        const d: Delivery<'fleet.changed'> = {
          rooms: ['staff:live'],
          type: 'fleet.changed',
          id: `fleet:${n.d}:${n.on ? 'on' : 'off'}:${iso(n.at)}`,
          data: { driverId: n.d, online: n.on },
        };
        out.push(d);
      }
      if (!n.on || n.lat == null || n.lng == null || !n.at) return out;
      const point = { lat: n.lat, lng: n.lng, heading: n.h ?? 0, at: iso(n.at) };
      const fleet: Delivery<'fleet.position'> = {
        rooms: ['staff:live'],
        type: 'fleet.position',
        id: `pos:${n.d}:${point.at}`,
        data: { driverId: n.d, ...point },
      };
      out.push(fleet);
      const trip = await look.currentTrip(n.d);
      if (trip) {
        const d: Delivery<'trip.position'> = {
          rooms: [`customer:${trip.customerId}`],
          type: 'trip.position',
          id: `pos:${n.d}:${point.at}`,
          data: { trip: tripNumber(trip.number), ...point },
        };
        out.push(d);
      }
      return out;
    }
    case 'note': {
      // Push-only kinds already have their own live events (offer.new, trip.*, chat).
      if ((n.a !== 'customer' && n.a !== 'driver') || PUSH_ONLY.includes(n.k as NotificationKind))
        return [];
      const d: Delivery<'notification.new'> = {
        rooms: [`${n.a}:${n.u}`],
        type: 'notification.new',
        // The same event id a push for it carries (D-039, D-056).
        id: eventIdOf(n.id),
        data: { id: n.id, kind: n.k as LiveDataOf<'notification.new'>['kind'] },
      };
      return [d];
    }
    case 'session':
      return [];
  }
}
