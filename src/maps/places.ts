import { z } from 'zod';
import { latLng, straightKm, type LatLng } from './geo.js';
import { SEED_PLACES } from './seed-places.js';

export const placeView = z.object({
  id: z.string(),
  /** "Kaneshie Market" */
  title: z.string(),
  /** "Kaneshie, Accra" */
  subtitle: z.string(),
  /** Town or neighbourhood for short titles ("Kaneshie", "Tema"). */
  area: z.string().optional(),
  coord: latLng,
  kind: z.literal('search'),
});
export type PlaceView = Omit<z.infer<typeof placeView>, 'kind'>;

/** Place search and "nearest address" (Google Places first, D-049; behind this interface). */
export abstract class PlacesProvider {
  abstract search(query: string, near?: LatLng): Promise<PlaceView[]>;
  /** The address of a pin on the map; null where nothing is known. */
  abstract reverse(at: LatLng): Promise<PlaceView | null>;
}

/** DEVELOPMENT STAND-IN: searches the designs' place list. Refused in production. */
export class SeedPlacesProvider extends PlacesProvider {
  search(query: string, near?: LatLng): Promise<PlaceView[]> {
    const q = query.trim().toLowerCase();
    const found = SEED_PLACES.filter((p) => `${p.title} ${p.subtitle}`.toLowerCase().includes(q));
    if (near) found.sort((a, b) => straightKm(near, a.coord) - straightKm(near, b.coord));
    return Promise.resolve(found.slice(0, 6));
  }

  reverse(at: LatLng): Promise<PlaceView | null> {
    const nearest = [...SEED_PLACES].sort(
      (a, b) => straightKm(at, a.coord) - straightKm(at, b.coord),
    )[0];
    // Further than 3 km from anything known: say nothing rather than a wrong address.
    if (!nearest || straightKm(at, nearest.coord) > 3) return Promise.resolve(null);
    return Promise.resolve({
      ...nearest,
      id: `pin:${at.latitude.toFixed(5)},${at.longitude.toFixed(5)}`,
      coord: at,
    });
  }
}
