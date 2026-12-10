import type { LatLng } from './geo.js';
import { straightKm } from './geo.js';

export interface Route {
  distanceM: number;
  durationS: number;
  /**
   * True when the distance is an estimate rather than a road route (the development
   * stand-in). Production refuses the stand-in, so a real fare never uses an estimate.
   */
  estimate: boolean;
}

/**
 * Road distance and driving time through the given points (pickup, stops, drop-off).
 * Google Routes API first (D-049, spec §10); kept behind this interface so a truck-routing
 * provider or Ghana road-restriction data can replace it. Car routes do not know truck
 * height or weight limits.
 */
export abstract class RoutingProvider {
  abstract route(points: LatLng[]): Promise<Route>;
}

/**
 * DEVELOPMENT STAND-IN until the Google Maps key exists: the straight line × 1.18 and
 * 1.77 minutes per km, which gives the design's "31 km, 55 min" from Abossey Okai to
 * Community 1 Market. Refused in production (MAPS_PROVIDER).
 */
export class EstimateRoutingProvider extends RoutingProvider {
  route(points: LatLng[]): Promise<Route> {
    let km = 0;
    for (let i = 1; i < points.length; i++) km += straightKm(points[i - 1], points[i]);
    const roadKm = km * 1.18;
    return Promise.resolve({
      distanceM: Math.round(roadKm * 1000),
      durationS: Math.round(roadKm * 1.77 * 60),
      estimate: true,
    });
  }
}
