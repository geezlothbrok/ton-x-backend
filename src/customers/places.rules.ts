/** Recent places offered in CRoute "Saved and recent", after the customer's saved ones. */
export const RECENT_PLACES = 5;
/** Two points closer than this are the same place. */
export const SAME_PLACE_METRES = 30;

/**
 * Saved place kinds a customer has at most one of: saving another replaces it. Shops,
 * warehouses and other saved places can be many (up to the limit).
 */
export const ONE_EACH = ['home', 'work'] as const;

export function isOneEach(kind: string): kind is (typeof ONE_EACH)[number] {
  return (ONE_EACH as readonly string[]).includes(kind);
}

interface Point {
  lat: number;
  lng: number;
}

export interface TripSpot extends Point {
  id: string;
  title: string;
  subtitle: string;
  area: string | null;
  note: string;
}

/** Straight-line metres, good enough at these distances. */
export function metresBetween(a: Point, b: Point): number {
  const y = (a.lat - b.lat) * 111_320;
  const x = (a.lng - b.lng) * 111_320 * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  return Math.hypot(x, y);
}

/**
 * Pickups and drop-offs from the customer's trips (newest first in `spots`), one per place,
 * leaving out places already saved and repeats (same spot, or the same name and street).
 */
export function recentPlaces<T extends TripSpot>(
  spots: T[],
  saved: Point[],
  max = RECENT_PLACES,
): T[] {
  const out: T[] = [];
  const near = (p: Point, list: Point[]) =>
    list.some((q) => metresBetween(p, q) < SAME_PLACE_METRES);
  const named = (s: TripSpot) => `${s.title}|${s.subtitle}`.trim().toLowerCase();
  for (const s of spots) {
    if (out.length >= max) break;
    if (near(s, saved) || near(s, out) || out.some((o) => named(o) === named(s))) continue;
    out.push(s);
  }
  return out;
}
