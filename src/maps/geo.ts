import { z } from 'zod';

/**
 * A point on the map. TON X works in Ghana only, so a point outside Ghana's box (with a
 * small margin) is refused: it is a mistake or someone testing the API.
 */
export const GHANA = { south: 4.5, north: 11.3, west: -3.4, east: 1.3 };

export const latLng = z.object({
  latitude: z.number().min(GHANA.south).max(GHANA.north),
  longitude: z.number().min(GHANA.west).max(GHANA.east),
});
export type LatLng = z.infer<typeof latLng>;

/** Straight-line distance in km (haversine). Never a fare by itself: fares use roads. */
export function straightKm(a: LatLng, b: LatLng): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

/** Pickup and drop-off closer than this are the same place: no trip to price. */
export const SAME_PLACE_KM = 0.05;

/** Straight-line distance in metres. */
export const metresBetween = (a: LatLng, b: LatLng) => straightKm(a, b) * 1000;

/**
 * Compass bearing from `a` to `b` in whole degrees (0 = north, 90 = east), as phones give
 * a heading.
 */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const lat1 = rad(a.latitude);
  const lat2 = rad(b.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return Math.round((deg + 360) % 360) % 360;
}
