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
  /**
   * The road line of this route, Google's encoded polyline (precision 5), when the provider
   * gave one in the same request (D-076): the price screen draws it. Absent for estimates.
   */
  polyline?: string;
}

/**
 * Road distance and driving time through the given points (pickup, stops, drop-off).
 * Google Routes API first (D-049, spec §10); kept behind this interface so a truck-routing
 * provider or Ghana road-restriction data can replace it. Car routes do not know truck
 * height or weight limits.
 */
export abstract class RoutingProvider {
  abstract route(points: LatLng[]): Promise<Route>;

  /** Whether `shape` can give road lines (Google); the estimate cannot (D-076). */
  readonly roadShapes: boolean = false;

  /**
   * The road line through the points, with its distance and driving time, for the trip
   * maps (D-076). Null when this provider has no road lines or the provider did not answer;
   * the apps then draw straight segments.
   */
  shape(points: LatLng[]): Promise<RoadShape | null> {
    void points;
    return Promise.resolve(null);
  }
}

/** A road line: Google's encoded polyline (precision 5), its length and driving time. */
export interface RoadShape {
  polyline: string;
  distanceM: number;
  durationS: number;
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
