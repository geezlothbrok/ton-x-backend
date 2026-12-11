import { Logger } from '@nestjs/common';
import { latLng, type LatLng } from './geo.js';
import { PlacesProvider, type PlaceView } from './places.js';
import { EstimateRoutingProvider, RoutingProvider, type RoadShape, type Route } from './routing.js';

/**
 * Google Maps Platform behind RoutingProvider and PlacesProvider (MAPS_PROVIDER=google).
 *
 * - Routes API (computeRoutes), driving, without live traffic: fares use the road distance
 *   only, so the cheaper "Essentials" request is enough. On any failure the quote still
 *   goes through on the estimate (straight line × 1.18, `estimate: true`), with a warning.
 *   The road line comes in the same request (D-076), still an Essentials request: quotes
 *   send it to the price screen, trip maps draw it. On failure there is no line and the
 *   apps draw straight segments.
 * - Places API (New): autocomplete limited to Ghana, then each suggestion's coordinates.
 *   On failure the search is empty and the pin lookup knows nothing (callers already show
 *   "Pinned spot"), with a warning.
 *
 * The key goes in the X-Goog-Api-Key header, never in a URL, and is never logged. Addresses
 * and search words are not logged either. Uses Node's built-in fetch.
 */

/** What the providers need from Redis (ioredis fits). */
export interface MapsCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
}

const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const PLACES_URL = 'https://places.googleapis.com/v1';

/**
 * Road distance, driving time and the road line (D-076), for quotes (`route`, the price
 * screen draws the line) and trip maps (`shape`): one request gives all three. Billing is
 * by the fields asked for, and `routes.polyline` is not a Pro or Enterprise field (only
 * traffic on the line is, and it is not asked for), so this is a Compute Routes
 * Essentials request, the same price as distance and time alone.
 */
export const SHAPE_FIELDS = 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline';
/** The suggestion's id and its two lines of text. */
export const AUTOCOMPLETE_FIELDS =
  'suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat';
/**
 * Coordinates and the area for a suggestion. The title comes from the suggestion, so the
 * place name (displayName, a dearer field) is not asked for: these are Essentials fields.
 */
export const DETAILS_FIELDS = 'location,formattedAddress,addressComponents';
/** The nearest named place to a pin. */
export const NEARBY_FIELDS =
  'places.displayName,places.formattedAddress,places.location,places.addressComponents';

const ROUTE_TIMEOUT_MS = 5_000;
const PLACES_TIMEOUT_MS = 3_000;
/** After Google times out, refuses for load or errors, wait this long before asking again. */
const COOL_DOWN_MS = 30_000;
/** Bias the search to this far around the caller (Google's limit is 50 km). */
const BIAS_RADIUS_M = 50_000;
/** Look for a named place this far around a pin. */
const NEARBY_RADIUS_M = 500;
/** Pins are looked up on a grid of this many degrees (about 550 m), one lookup per cell. */
const PIN_GRID = 0.005;
const SEARCH_CACHE_S = 10 * 60;
const PLACE_CACHE_S = 24 * 60 * 60;

/** A Google call that did not give an answer; `why` is safe to log. */
export class GoogleMapsError extends Error {
  constructor(readonly why: string) {
    super(why);
  }
}

/** Sends requests to Google with the key in a header, a timeout, and a pause after failures. */
export class GoogleMapsClient {
  private pausedUntil = 0;

  constructor(
    private readonly apiKey: string,
    private readonly now: () => number = Date.now,
  ) {}

  async request<T>(
    url: string,
    opts: { fieldMask: string; body?: object; timeoutMs: number },
  ): Promise<T> {
    if (this.now() < this.pausedUntil) throw new GoogleMapsError('paused after a recent failure');
    let res: Response;
    try {
      res = await fetch(url, {
        method: opts.body ? 'POST' : 'GET',
        headers: {
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask': opts.fieldMask,
          accept: 'application/json',
          ...(opts.body && { 'content-type': 'application/json' }),
        },
        ...(opts.body && { body: JSON.stringify(opts.body) }),
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (e) {
      this.pause();
      const name = (e as Error).name;
      throw new GoogleMapsError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'network error',
      );
    }
    if (!res.ok) {
      if (res.status === 429 || res.status >= 500) this.pause();
      const err = (await res.json().catch(() => ({}))) as {
        error?: { status?: string; message?: string };
      };
      const detail = [err.error?.status, err.error?.message?.slice(0, 160)]
        .filter(Boolean)
        .join(' ');
      throw new GoogleMapsError(`HTTP ${res.status}${detail ? ` ${detail}` : ''}`);
    }
    return (await res.json()) as T;
  }

  private pause() {
    this.pausedUntil = this.now() + COOL_DOWN_MS;
  }
}

const why = (e: unknown) => (e instanceof GoogleMapsError ? e.why : String(e));

const toLatLng = (p: LatLng) => ({ latitude: p.latitude, longitude: p.longitude });
const waypoint = (p: LatLng) => ({ location: { latLng: toLatLng(p) } });

/** Road routes from the Routes API, with the estimate when Google does not answer. */
export class GoogleRoutingProvider extends RoutingProvider {
  private readonly logger = new Logger('Maps');
  private readonly fallback = new EstimateRoutingProvider();

  constructor(private readonly client: GoogleMapsClient) {
    super();
  }

  override readonly roadShapes = true;

  /** Distance and time, with the road line when Google sends one (the same request). */
  async route(points: LatLng[]): Promise<Route> {
    try {
      const r = await this.compute(points);
      return {
        distanceM: r.distanceM,
        durationS: r.durationS,
        estimate: false,
        ...(r.polyline && { polyline: r.polyline }),
      };
    } catch (e) {
      this.logger.warn(
        `Google route failed (${why(e)}); using the estimate for ${points.length} points`,
      );
      return this.fallback.route(points);
    }
  }

  /** The road line for a trip map (D-076); null when Google does not answer. */
  override async shape(points: LatLng[]): Promise<RoadShape | null> {
    try {
      const r = await this.compute(points);
      if (!r.polyline) throw new GoogleMapsError('no road line in the answer');
      return { polyline: r.polyline, distanceM: r.distanceM, durationS: r.durationS };
    } catch (e) {
      this.logger.warn(`Google road line failed (${why(e)}); straight lines for now`);
      return null;
    }
  }

  /** One computeRoutes request: driving, no live traffic, SHAPE_FIELDS (Essentials). */
  private async compute(points: LatLng[]) {
    const res = await this.client.request<{
      routes?: {
        distanceMeters?: number;
        duration?: string;
        polyline?: { encodedPolyline?: string };
      }[];
    }>(ROUTES_URL, {
      fieldMask: SHAPE_FIELDS,
      timeoutMs: ROUTE_TIMEOUT_MS,
      body: {
        origin: waypoint(points[0]),
        destination: waypoint(points[points.length - 1]),
        intermediates: points.slice(1, -1).map(waypoint),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE',
        units: 'METRIC',
      },
    });
    const r = res.routes?.[0];
    // An empty answer means no road route (e.g. across water). Zero metres is a real
    // route only when every point is the same spot.
    if (!r) throw new GoogleMapsError('no route found');
    const durationS = Number(/^(\d+(?:\.\d+)?)s$/.exec(r.duration ?? '0s')?.[1] ?? NaN);
    if (!Number.isFinite(durationS)) throw new GoogleMapsError('unreadable duration');
    return {
      distanceM: r.distanceMeters ?? 0,
      durationS: Math.round(durationS),
      polyline: r.polyline?.encodedPolyline,
    };
  }
}

interface AddressComponent {
  longText?: string;
  types?: string[];
}
interface Details {
  location?: { latitude?: number; longitude?: number };
  formattedAddress?: string;
  addressComponents?: AddressComponent[];
}
interface Suggestion {
  placePrediction?: {
    placeId?: string;
    structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
  };
}

/** The most local named area: neighbourhood, then town, then district. */
const AREA_TYPES = [
  'neighborhood',
  'sublocality_level_1',
  'sublocality',
  'locality',
  'administrative_area_level_2',
];
export function areaOf(parts: AddressComponent[] = []): string | undefined {
  for (const type of AREA_TYPES) {
    const hit = parts.find((p) => p.types?.includes(type) && p.longText);
    if (hit) return hit.longText;
  }
  return undefined;
}

/** "Kaneshie, Accra, Ghana" → "Kaneshie, Accra": every place is in Ghana. */
const withoutCountry = (s: string) => s.replace(/,?\s*Ghana$/i, '').trim();

/** A point inside Ghana's box, or null (Google can suggest a place across the border). */
function inGhana(loc: Details['location']): LatLng | null {
  const parsed = latLng.safeParse(loc ?? {});
  return parsed.success ? parsed.data : null;
}

/** "Kaneshie Market, Kaneshie, Accra, Ghana" without the title: "Kaneshie, Accra". */
function subtitleFrom(title: string, address: string | undefined): string {
  const rest = withoutCountry(address ?? '');
  return rest.startsWith(`${title}, `) ? rest.slice(title.length + 2) : rest;
}

/** Place search and pin addresses from the Places API (New), cached in Redis. */
export class GooglePlacesProvider extends PlacesProvider {
  private readonly logger = new Logger('Maps');

  constructor(
    private readonly client: GoogleMapsClient,
    private readonly cache: MapsCache,
  ) {
    super();
  }

  /**
   * Up to five suggestions in Ghana, near the caller first when known. The interface gives
   * coordinates with every result (the apps price from them at once), so each suggestion's
   * coordinates are looked up too (cached a day). No session token: a session ends with one
   * details lookup for the picked place, and this interface has no "picked" step.
   */
  async search(query: string, near?: LatLng): Promise<PlaceView[]> {
    const q = query.trim().toLowerCase();
    const key = `place-search:${near ? searchCell(near) : '-'}:${q}`;
    const hit = await this.cache.get(key);
    if (hit) return JSON.parse(hit) as PlaceView[];

    let suggestions: Suggestion[];
    try {
      const res = await this.client.request<{ suggestions?: Suggestion[] }>(
        `${PLACES_URL}/places:autocomplete`,
        {
          fieldMask: AUTOCOMPLETE_FIELDS,
          timeoutMs: PLACES_TIMEOUT_MS,
          body: {
            input: query.trim(),
            includedRegionCodes: ['gh'],
            languageCode: 'en',
            ...(near && {
              locationBias: { circle: { center: toLatLng(near), radius: BIAS_RADIUS_M } },
            }),
          },
        },
      );
      suggestions = res.suggestions ?? [];
    } catch (e) {
      this.logger.warn(`Google place search failed (${why(e)}); no results`);
      return [];
    }

    let failed = false;
    const found = await Promise.all(
      suggestions.slice(0, 6).map(async (s): Promise<PlaceView | null> => {
        const p = s.placePrediction;
        const title = p?.structuredFormat?.mainText?.text;
        if (!p?.placeId || !title) return null;
        const details = await this.details(p.placeId);
        if (!details) failed = true;
        const coord = inGhana(details?.location);
        if (!details || !coord) return null;
        const secondary = p.structuredFormat?.secondaryText?.text;
        return {
          id: p.placeId,
          title,
          subtitle: secondary
            ? withoutCountry(secondary)
            : subtitleFrom(title, details.formattedAddress),
          area: areaOf(details.addressComponents),
          coord,
        };
      }),
    );
    const places = found.filter((p): p is PlaceView => p !== null);
    // A list missing a place Google did not answer for is not kept: the next search retries.
    if (!failed) await this.cache.set(key, JSON.stringify(places), 'EX', SEARCH_CACHE_S);
    return places;
  }

  /**
   * The nearest named place within 500 m of a pin. Pins are looked up once per ~550 m cell
   * a day: trucks on the live map move all the time, and each lookup is billed.
   */
  async reverse(at: LatLng): Promise<PlaceView | null> {
    const lat = cell1(at.latitude);
    const lng = cell1(at.longitude);
    const key = `place-near:${lat.toFixed(3)},${lng.toFixed(3)}`;
    const hit = await this.cache.get(key);
    let near: { title: string; subtitle: string; area?: string } | null;
    if (hit) {
      near = JSON.parse(hit) as typeof near;
    } else {
      try {
        const res = await this.client.request<{
          places?: (Details & { displayName?: { text?: string } })[];
        }>(`${PLACES_URL}/places:searchNearby`, {
          fieldMask: NEARBY_FIELDS,
          timeoutMs: PLACES_TIMEOUT_MS,
          body: {
            locationRestriction: {
              circle: { center: { latitude: lat, longitude: lng }, radius: NEARBY_RADIUS_M },
            },
            rankPreference: 'DISTANCE',
            maxResultCount: 1,
            languageCode: 'en',
          },
        });
        const p = res.places?.[0];
        const title = p?.displayName?.text;
        near =
          p && title
            ? {
                title,
                subtitle: subtitleFrom(title, p.formattedAddress),
                area: areaOf(p.addressComponents),
              }
            : null;
      } catch (e) {
        this.logger.warn(`Google pin lookup failed (${why(e)}); no address`);
        return null;
      }
      // "Nothing named here" is kept too, so empty areas are not asked about again.
      await this.cache.set(key, JSON.stringify(near), 'EX', PLACE_CACHE_S);
    }
    if (!near) return null;
    return {
      ...near,
      id: `pin:${at.latitude.toFixed(5)},${at.longitude.toFixed(5)}`,
      coord: at,
    };
  }

  /** A place's coordinates and address parts; null when Google does not answer. */
  private async details(placeId: string): Promise<Details | null> {
    const key = `place:${placeId}`;
    const hit = await this.cache.get(key);
    if (hit) return JSON.parse(hit) as Details;
    try {
      const d = await this.client.request<Details>(
        `${PLACES_URL}/places/${encodeURIComponent(placeId)}`,
        { fieldMask: DETAILS_FIELDS, timeoutMs: PLACES_TIMEOUT_MS },
      );
      const kept: Details = {
        location: d.location,
        formattedAddress: d.formattedAddress,
        addressComponents: d.addressComponents?.map((c) => ({
          longText: c.longText,
          types: c.types,
        })),
      };
      await this.cache.set(key, JSON.stringify(kept), 'EX', PLACE_CACHE_S);
      return kept;
    } catch (e) {
      this.logger.warn(`Google place details failed (${why(e)})`);
      return null;
    }
  }
}

/** The pin grid cell's centre for one coordinate. */
const cell1 = (v: number) => Math.round(v / PIN_GRID) * PIN_GRID;
/** "5.60,-0.19" (about 1 km): searches from callers this close share a cache entry. */
const searchCell = (p: LatLng) => `${p.latitude.toFixed(2)},${p.longitude.toFixed(2)}`;
