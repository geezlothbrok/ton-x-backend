import { GHANA, bearingDeg, metresBetween, straightKm, type LatLng } from '../maps/geo.js';

/**
 * Dispatch numbers (D-049, approved by the owner 2026-12-10) and the checks every driver
 * position goes through before it is used (Spec §6: "Do not trust driver GPS coordinates
 * blindly"). Pure functions, so they are unit-tested on their own.
 */

/**
 * Each driver has this long to answer an offer (DRequest's 20-second countdown). The
 * starting value of Settings "Seconds to accept a load"; dispatch uses the saved one.
 */
export const OFFER_SECONDS = 20;
/** A little time for the network: an accept sent in the last second still counts. */
export const ANSWER_GRACE_SECONDS = 3;
/**
 * Look this far around the pickup first, then this far (km). The starting values of
 * Settings "First search distance" and "Widest search"; dispatch uses the saved ones.
 */
export const RADII_KM = [10, 25] as const;
/** Drivers asked before "No driver found" (one search). */
export const MAX_DRIVERS = 5;
/** A search for now also ends after this long, even if fewer drivers were asked. */
export const SEARCH_SECONDS = 150;
/** With nobody to ask, look again this often while the search lasts. */
export const RETRY_SECONDS = 10;
/** A position older than this is not used to offer loads (the phone stopped sending). */
export const FRESH_SECONDS = 120;
/** A later load nobody took ahead is offered like a load for now this long before pickup. */
export const LATER_SEARCH_MINUTES = 30;
/** Two later loads taken by one driver must start at least this far apart. */
export const LATER_GAP_HOURS = 3;
/** A trip booked for later becomes the driver's current trip this long before pickup. */
export const LATER_CURRENT_MINUTES = 60;
/**
 * D-092 next load: a driver on the way to the drop-off is offered loads around where they
 * are once this close to it (straight line, about 10 minutes), and while offloading or
 * waiting to be paid. One next load at a time.
 */
export const NEXT_LOAD_KM = 5;
/** D-092: what the customer of a next load is told offloading takes, in minutes. */
export const OFFLOAD_MINUTES = 20;
/** Average speed for "minutes to the pickup" until the maps provider gives a road time. */
export const CITY_KMH = 26;

// ——— Positions ———

/** A position the phone took (DOnline, during a trip). Speed in m/s, as phones give it. */
export interface Point {
  latitude: number;
  longitude: number;
  /** Metres, as the phone reports it. */
  accuracy: number;
  heading?: number | null;
  speed?: number | null;
  /** When the phone took it (ISO). */
  at: string;
}

/** The last position the server accepted. */
export interface Accepted {
  latitude: number;
  longitude: number;
  at: Date;
}

/** Points less precise than this are not used (the phone is guessing). */
export const MAX_ACCURACY_M = 100;
/** A point dated more than this ahead of the server clock is refused. */
export const MAX_FUTURE_SECONDS = 30;
/** Points older than this are not used for the driver's position (sent late). */
export const MAX_AGE_SECONDS = 600;
/** Faster than this between two points is a jump, not driving (km/h). */
export const MAX_KMH = 150;
/** Moves shorter than this are never jumps (GPS wanders a little). */
const JITTER_KM = 1;
/** After a gap this long the previous point says nothing about the next one. */
const GAP_SECONDS = 600;

export type Refusal = 'imprecise' | 'future' | 'old' | 'outside' | 'out_of_order' | 'jump';

/**
 * Why a point cannot be used, or null when it can. `last` is the last accepted point;
 * `now` the server clock.
 */
export function checkPoint(p: Point, last: Accepted | null, now: Date): Refusal | null {
  const at = new Date(p.at);
  if (Number.isNaN(at.getTime())) return 'old';
  if (at.getTime() > now.getTime() + MAX_FUTURE_SECONDS * 1000) return 'future';
  if (at.getTime() < now.getTime() - MAX_AGE_SECONDS * 1000) return 'old';
  if (!(p.accuracy >= 0) || p.accuracy > MAX_ACCURACY_M) return 'imprecise';
  if (!inGhana(p)) return 'outside';
  if (!last) return null;
  const seconds = (at.getTime() - last.at.getTime()) / 1000;
  if (seconds <= 0) return 'out_of_order';
  if (seconds > GAP_SECONDS) return null;
  const km = straightKm(last, p);
  if (km > JITTER_KM && km / (seconds / 3600) > MAX_KMH) return 'jump';
  return null;
}

export const inGhana = (p: LatLng) =>
  p.latitude >= GHANA.south &&
  p.latitude <= GHANA.north &&
  p.longitude >= GHANA.west &&
  p.longitude <= GHANA.east;

/** After this many jumps in a row the new place is believed (the old point was wrong). */
export const JUMPS_TO_MOVE = 3;

/** Heading in whole degrees 0–359, or null when the phone does not know it. */
export function headingOf(h?: number | null): number | null {
  if (h === null || h === undefined || !Number.isFinite(h) || h < 0) return null;
  return Math.round(h) % 360;
}

/** Below this speed (m/s, walking pace) a heading of 0 says nothing about the direction. */
export const HEADING_MIN_SPEED = 1;

/**
 * The phone's own heading when it can be used (D-076). Many phones, and the Android
 * emulator, send no heading, or 0 with no speed or a tiny one, when they do not know it.
 */
export function phoneHeading(p: Pick<Point, 'heading' | 'speed'>): number | null {
  const h = headingOf(p.heading);
  if (h === null) return null;
  const moving =
    typeof p.speed === 'number' && Number.isFinite(p.speed) && p.speed >= HEADING_MIN_SPEED;
  return h === 0 && !moving ? null : h;
}

/** Moves shorter than this say nothing about the direction (GPS wanders a few metres). */
export const HEADING_MIN_M = 15;

/**
 * The truck's heading after an accepted point (D-076): the phone's when it knows it;
 * otherwise the direction from `from` (where the heading was last worked out) when the
 * truck moved more than 15 m since; otherwise the last heading. `from` is the place the
 * next point is measured from, so a truck creeping a few metres at a time still turns once
 * it has gone 15 m.
 */
export function headingFor(
  p: Point,
  from: LatLng | null,
  lastHeading: number | null,
): { heading: number | null; from: LatLng } {
  const here = { latitude: p.latitude, longitude: p.longitude };
  const own = phoneHeading(p);
  if (own !== null) return { heading: own, from: here };
  if (from && metresBetween(from, here) > HEADING_MIN_M)
    return { heading: bearingDeg(from, here), from: here };
  return { heading: lastHeading, from: from ?? here };
}

/** m/s → km/h, capped to what the database allows; null when unknown. */
export function kmhOf(speed?: number | null): number | null {
  if (speed === null || speed === undefined || !Number.isFinite(speed) || speed < 0) return null;
  return Math.min(250, Math.round(speed * 3.6));
}

// ——— Searches ———

/** Which radius to look in: the first that has someone, else the widest. */
export function pickRadius<T>(
  byRadius: T[][],
  radii: readonly number[] = RADII_KM,
): { radiusKm: number; list: T[] } {
  for (let i = 0; i < byRadius.length; i++) {
    if (byRadius[i].length > 0) return { radiusKm: radii[i], list: byRadius[i] };
  }
  return { radiusKm: radii[radii.length - 1], list: [] };
}

/** Is the search over? Asked enough drivers, or out of time. */
export function searchOver(tried: number, endsAt: Date | null, now: Date, later: boolean) {
  if (endsAt && now.getTime() >= endsAt.getTime()) return true;
  // A later load keeps looking until its pickup time; a load for now stops at 5 drivers.
  return !later && tried >= MAX_DRIVERS;
}

/** The customer's progress bar (CSearching): drivers asked or time passed, whichever is more. */
export function searchProgress(tried: number, startedAt: Date, endsAt: Date | null, now: Date) {
  const byDrivers = tried / MAX_DRIVERS;
  const total = endsAt ? endsAt.getTime() - startedAt.getTime() : SEARCH_SECONDS * 1000;
  const byTime = total > 0 ? (now.getTime() - startedAt.getTime()) / total : 1;
  const share = Math.max(byDrivers, byTime);
  return Math.round(Math.min(0.95, Math.max(0.08, share)) * 100) / 100;
}

/** Minutes to drive a distance at city speed (at least 1). */
export const minutesFor = (km: number) => Math.max(1, Math.round((km / CITY_KMH) * 60));

/** Road km from a straight line (the estimate's 1.18, until the maps provider is used). */
export const roadKm = (a: LatLng, b: LatLng) => straightKm(a, b) * 1.18;
