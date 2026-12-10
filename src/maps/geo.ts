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
