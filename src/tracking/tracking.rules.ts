/**
 * The receiver's tracking link (CShare, D-053 follow-up), kept apart from the database so
 * it can be tested alone. Anyone holding the link sees the trip's progress, the truck's
 * rough position and the time to the drop-off; never a phone number, the PIN, a price or
 * the customer's details.
 */
import type { BookingStatus } from '../generated/prisma/client.js';
import { LATER_CURRENT_MINUTES } from '../dispatch/rules.js';

/** The link keeps working this long after delivery or a cancel, so the end is seen. */
export const GRACE_MINUTES = 60;
/**
 * However the trip goes, a link ends this long after the pickup time (or after it was made,
 * for a load for now), so a trip stuck in some state never keeps a link open for ever.
 */
export const CAP_HOURS = 72;
/** Page views per address per minute (the page refreshes every 15 seconds). */
export const VIEWS_PER_MINUTE = 60;
/** New links per trip per hour (making the same link again does not count). */
export const LINKS_PER_HOUR = 10;
/** 24 random bytes as base64url: 32 characters, 192 bits. */
export const TOKEN_BYTES = 24;
export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{32}$/;

export const TRACKING_STAGES = [
  'booked',
  'finding_truck',
  'no_truck',
  'to_pickup',
  'at_pickup',
  'on_the_way',
  'at_dropoff',
  'delivered',
  'cancelled',
] as const;
export type TrackingStage = (typeof TRACKING_STAGES)[number];

interface TripState {
  status: BookingStatus;
  pickupAt: Date | null;
  searchEndsAt: Date | null;
}

/** The trip as the receiver sees it. */
export function stageOf(b: TripState, now = new Date()): TrackingStage {
  switch (b.status) {
    case 'requested':
      // A later load waits quietly until its search starts 30 minutes before pickup.
      return b.pickupAt && !b.searchEndsAt ? 'booked' : 'finding_truck';
    case 'offered':
      return 'finding_truck';
    case 'no_driver_found':
      return 'no_truck';
    case 'accepted':
      // A later load a driver took ahead of the day stays "booked" until the hour before.
      return b.pickupAt && b.pickupAt.getTime() > now.getTime() + LATER_CURRENT_MINUTES * 60_000
        ? 'booked'
        : 'to_pickup';
    case 'arrived_pickup':
      return 'at_pickup';
    case 'in_transit':
      return 'on_the_way';
    case 'arrived_dropoff':
      return 'at_dropoff';
    case 'delivered':
    case 'completed':
    case 'disputed':
      return 'delivered';
    case 'cancelled_by_customer':
    case 'cancelled_by_driver':
      return 'cancelled';
  }
}

/** The driver's first name and the plate: only while a driver has the trip under way. */
export const showsDriver = (s: TrackingStage) =>
  s === 'to_pickup' || s === 'at_pickup' || s === 'on_the_way' || s === 'at_dropoff';

/**
 * The truck's position: only once the goods are on it. Before loading it would show where
 * the sender is, and the receiver has nothing to wait for yet.
 */
export const showsTruck = (s: TrackingStage) => s === 'on_the_way' || s === 'at_dropoff';

/** When the trip ended for the receiver (delivered, cancelled, no truck), or null. */
export function endedAt(b: {
  status: BookingStatus;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  updatedAt: Date;
}): Date | null {
  switch (b.status) {
    case 'delivered':
    case 'completed':
    case 'disputed':
      return b.deliveredAt ?? b.updatedAt;
    case 'cancelled_by_customer':
    case 'cancelled_by_driver':
      return b.cancelledAt ?? b.updatedAt;
    case 'no_driver_found':
      return b.updatedAt;
    default:
      return null;
  }
}

/** When a link made at `madeAt` stops working: the trip's end plus the grace, or the cap. */
export function linkEndsAt(
  b: Parameters<typeof endedAt>[0] & { pickupAt: Date | null },
  madeAt: Date,
): Date {
  const from = Math.max(madeAt.getTime(), b.pickupAt?.getTime() ?? 0);
  const cap = from + CAP_HOURS * 3_600_000;
  const ended = endedAt(b);
  return new Date(ended ? Math.min(ended.getTime() + GRACE_MINUTES * 60_000, cap) : cap);
}

/** About 100 m: the receiver sees where the truck is, not exactly where the driver stands. */
export const blur = (x: number) => Math.round(x * 1000) / 1000;
export const roughHeading = (h: number | null) => (Math.round((h ?? 0) / 15) * 15) % 360;
