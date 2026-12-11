import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOCOMPLETE_FIELDS,
  DETAILS_FIELDS,
  GoogleMapsClient,
  GooglePlacesProvider,
  GoogleRoutingProvider,
  NEARBY_FIELDS,
  SHAPE_FIELDS,
  type MapsCache,
} from './google.js';
import { EstimateRoutingProvider } from './routing.js';

/** Looks like a key; not a real one. */
const KEY = `AIza${'x'.repeat(35)}`;
const ACCRA = { latitude: 5.6037, longitude: -0.187 };
const TEMA = { latitude: 5.6698, longitude: -0.0166 };
const KANESHIE = { latitude: 5.5649, longitude: -0.2365 };

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

/** A stand-in for fetch: answers each request with `reply(url)` and keeps what it got. */
function mockFetch(reply: (url: string, body: unknown) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const fn = vi.fn((url: string, init: RequestInit) => {
    const body = init.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : undefined;
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body,
    });
    const r = reply(url, body);
    return Promise.resolve(
      new Response(JSON.stringify(r.body), {
        status: r.status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

/** An in-memory Redis for the place caches. */
function memoryCache(): MapsCache & { data: Map<string, { value: string; ttl: number }> } {
  const data = new Map<string, { value: string; ttl: number }>();
  return {
    data,
    get: (k) => Promise.resolve(data.get(k)?.value ?? null),
    set: (k, value, _mode, ttl) => {
      data.set(k, { value, ttl });
      return Promise.resolve('OK');
    },
  };
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Every request carries the key in a header and never in the URL. */
function expectKeyInHeaderOnly(calls: Call[]) {
  for (const c of calls) {
    expect(c.headers['X-Goog-Api-Key']).toBe(KEY);
    expect(c.url).not.toContain(KEY);
    expect(c.url).not.toMatch(/[?&]key=/);
  }
}

/** The key never reaches the log. */
function expectKeyNotLogged() {
  for (const args of warn.mock.calls) expect(JSON.stringify(args)).not.toContain(KEY);
}

describe('Google routes', () => {
  it('asks the Routes API for distance, time and the road line in one request, without traffic', async () => {
    const calls = mockFetch(() => ({
      status: 200,
      body: {
        routes: [
          { distanceMeters: 27_412, duration: '2245s', polyline: { encodedPolyline: 'line_1' } },
        ],
      },
    }));
    const routing = new GoogleRoutingProvider(new GoogleMapsClient(KEY));
    const route = await routing.route([ACCRA, KANESHIE, TEMA]);

    expect(route).toEqual({
      distanceM: 27_412,
      durationS: 2245,
      estimate: false,
      polyline: 'line_1',
    });
    // One request per route: the line costs no second call (D-076).
    expect(calls).toHaveLength(1);
    const [c] = calls;
    expect(c.method).toBe('POST');
    expect(c.url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    // Distance, time and the line, no traffic: a Compute Routes Essentials request.
    expect(c.headers['X-Goog-FieldMask']).toBe(SHAPE_FIELDS);
    expect(c.body).not.toHaveProperty('extraComputations');
    expectKeyInHeaderOnly(calls);
    expect(c.body).toEqual({
      origin: { location: { latLng: ACCRA } },
      destination: { location: { latLng: TEMA } },
      intermediates: [{ location: { latLng: KANESHIE } }],
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE',
      units: 'METRIC',
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads a route Google leaves zero fields out of (the same spot twice)', async () => {
    mockFetch(() => ({ status: 200, body: { routes: [{}] } }));
    const routing = new GoogleRoutingProvider(new GoogleMapsClient(KEY));
    expect(await routing.route([ACCRA, ACCRA])).toEqual({
      distanceM: 0,
      durationS: 0,
      estimate: false,
    });
  });

  it('gives the route without a line when Google sends none', async () => {
    mockFetch(() => ({
      status: 200,
      body: { routes: [{ distanceMeters: 9_120, duration: '960s', polyline: {} }] },
    }));
    const routing = new GoogleRoutingProvider(new GoogleMapsClient(KEY));
    const route = await routing.route([ACCRA, TEMA]);
    expect(route).toEqual({ distanceM: 9_120, durationS: 960, estimate: false });
    expect(route).not.toHaveProperty('polyline');
  });

  it('falls back to the estimate, with a warning, when Google fails', async () => {
    const calls = mockFetch(() => ({
      status: 500,
      body: { error: { status: 'INTERNAL', message: 'Internal error' } },
    }));
    const routing = new GoogleRoutingProvider(new GoogleMapsClient(KEY));
    const expected = await new EstimateRoutingProvider().route([ACCRA, TEMA]);

    expect(await routing.route([ACCRA, TEMA])).toEqual({ ...expected, estimate: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 500 INTERNAL'));
    expectKeyNotLogged();
    expect(calls).toHaveLength(1);
  });

  it('falls back when there is no road route', async () => {
    mockFetch(() => ({ status: 200, body: {} }));
    const route = await new GoogleRoutingProvider(new GoogleMapsClient(KEY)).route([ACCRA, TEMA]);
    expect(route.estimate).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no route found'));
  });

  it('falls back on a timeout, then waits 30 s before asking Google again', async () => {
    let now = 1_000_000;
    const fetchFn = vi.fn((_url: string, init: RequestInit) => {
      // The request gives the timeout signal; this stand-in rejects as fetch would.
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
    });
    vi.stubGlobal('fetch', fetchFn);
    const routing = new GoogleRoutingProvider(new GoogleMapsClient(KEY, () => now));

    expect((await routing.route([ACCRA, TEMA])).estimate).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    // Within the pause: no new request, still a quote.
    now += 10_000;
    expect((await routing.route([ACCRA, TEMA])).estimate).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    // After it: Google is asked again.
    now += 25_000;
    await routing.route([ACCRA, TEMA]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('does not pause on a refused request (one bad request is not an outage)', async () => {
    mockFetch(() => ({ status: 400, body: { error: { status: 'INVALID_ARGUMENT' } } }));
    const routing = new GoogleRoutingProvider(new GoogleMapsClient(KEY));
    await routing.route([ACCRA, TEMA]);
    await routing.route([ACCRA, TEMA]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });
});

/** Google's answers for "Kaneshie": two places in Ghana and one across the border. */
function placesReply(url: string): { status: number; body: unknown } {
  if (url.endsWith('places:autocomplete'))
    return {
      status: 200,
      body: {
        suggestions: [
          {
            placePrediction: {
              placeId: 'ChIJkaneshie',
              structuredFormat: {
                mainText: { text: 'Kaneshie Market' },
                secondaryText: { text: 'Kaneshie, Accra, Ghana' },
              },
            },
          },
          {
            placePrediction: {
              placeId: 'ChIJlome',
              structuredFormat: {
                mainText: { text: 'Kaneshie Shop' },
                secondaryText: { text: 'Lomé, Togo' },
              },
            },
          },
          {
            placePrediction: {
              placeId: 'ChIJpolice',
              structuredFormat: { mainText: { text: 'Kaneshie Police Station' } },
            },
          },
        ],
      },
    };
  if (url.endsWith('/places/ChIJkaneshie'))
    return {
      status: 200,
      body: {
        location: KANESHIE,
        formattedAddress: 'Kaneshie Market, Kaneshie, Accra, Ghana',
        addressComponents: [
          { longText: 'Kaneshie', shortText: 'Kaneshie', types: ['neighborhood', 'political'] },
          { longText: 'Accra', shortText: 'Accra', types: ['locality', 'political'] },
          { longText: 'Ghana', shortText: 'GH', types: ['country', 'political'] },
        ],
      },
    };
  if (url.endsWith('/places/ChIJlome'))
    return { status: 200, body: { location: { latitude: 6.1319, longitude: 1.4 } } };
  if (url.endsWith('/places/ChIJpolice'))
    return {
      status: 200,
      body: {
        location: { latitude: 5.566, longitude: -0.235 },
        formattedAddress: 'Kaneshie Police Station, Winneba Rd, Accra, Ghana',
        addressComponents: [{ longText: 'Accra', types: ['locality', 'political'] }],
      },
    };
  return { status: 404, body: {} };
}

describe('Google road lines (D-076)', () => {
  it('asks for the encoded line with distance and time, still without traffic', async () => {
    const calls = mockFetch(() => ({
      status: 200,
      body: {
        routes: [
          { distanceMeters: 9_120, duration: '960s', polyline: { encodedPolyline: 'abc_def' } },
        ],
      },
    }));
    const routing = new GoogleRoutingProvider(new GoogleMapsClient(KEY));
    expect(routing.roadShapes).toBe(true);
    expect(await routing.shape([KANESHIE, ACCRA, TEMA])).toEqual({
      polyline: 'abc_def',
      distanceM: 9_120,
      durationS: 960,
    });
    const [c] = calls;
    expect(c.headers['X-Goog-FieldMask']).toBe(SHAPE_FIELDS);
    // No traffic on the line, no Pro fields: a Compute Routes Essentials request.
    expect(SHAPE_FIELDS).toBe(
      'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
    );
    expect(c.body).toMatchObject({
      intermediates: [{ location: { latLng: ACCRA } }],
      routingPreference: 'TRAFFIC_UNAWARE',
    });
    expect(c.body).not.toHaveProperty('extraComputations');
    expectKeyInHeaderOnly(calls);
  });

  it('gives no line, with a warning, when Google fails or sends none', async () => {
    mockFetch(() => ({ status: 403, body: { error: { status: 'PERMISSION_DENIED' } } }));
    const routing = new GoogleRoutingProvider(new GoogleMapsClient(KEY));
    expect(await routing.shape([ACCRA, TEMA])).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 403'));

    mockFetch(() => ({ status: 200, body: { routes: [{ distanceMeters: 5 }] } }));
    expect(await routing.shape([ACCRA, TEMA])).toBeNull();
    expectKeyNotLogged();
  });

  it('the estimate has no road lines', async () => {
    const estimate = new EstimateRoutingProvider();
    expect(estimate.roadShapes).toBe(false);
    expect(await estimate.shape([ACCRA, TEMA])).toBeNull();
  });
});

describe('Google place search', () => {
  it('asks for suggestions in Ghana near the caller, then each place with a tight field mask', async () => {
    const calls = mockFetch(placesReply);
    const cache = memoryCache();
    const places = new GooglePlacesProvider(new GoogleMapsClient(KEY), cache);
    const found = await places.search('  Kaneshie ', ACCRA);

    // The place across the border fails Ghana's box and is left out.
    expect(found).toEqual([
      {
        id: 'ChIJkaneshie',
        title: 'Kaneshie Market',
        subtitle: 'Kaneshie, Accra',
        area: 'Kaneshie',
        coord: KANESHIE,
      },
      {
        id: 'ChIJpolice',
        title: 'Kaneshie Police Station',
        subtitle: 'Winneba Rd, Accra',
        area: 'Accra',
        coord: { latitude: 5.566, longitude: -0.235 },
      },
    ]);
    expectKeyInHeaderOnly(calls);

    const auto = calls[0];
    expect(auto.method).toBe('POST');
    expect(auto.url).toBe('https://places.googleapis.com/v1/places:autocomplete');
    expect(auto.headers['X-Goog-FieldMask']).toBe(AUTOCOMPLETE_FIELDS);
    expect(auto.body).toEqual({
      input: 'Kaneshie',
      includedRegionCodes: ['gh'],
      languageCode: 'en',
      locationBias: { circle: { center: ACCRA, radius: 50_000 } },
    });

    const details = calls.slice(1);
    expect(details.map((c) => c.url).sort()).toEqual([
      'https://places.googleapis.com/v1/places/ChIJkaneshie',
      'https://places.googleapis.com/v1/places/ChIJlome',
      'https://places.googleapis.com/v1/places/ChIJpolice',
    ]);
    for (const c of details) {
      expect(c.method).toBe('GET');
      expect(c.body).toBeUndefined();
      expect(c.headers['X-Goog-FieldMask']).toBe(DETAILS_FIELDS);
    }
  });

  it('has no location bias without a caller position', async () => {
    const calls = mockFetch(placesReply);
    await new GooglePlacesProvider(new GoogleMapsClient(KEY), memoryCache()).search('Kaneshie');
    expect(calls[0].body).not.toHaveProperty('locationBias');
  });

  it('keeps answers in Redis, so the same search does not bill again', async () => {
    const calls = mockFetch(placesReply);
    const cache = memoryCache();
    const places = new GooglePlacesProvider(new GoogleMapsClient(KEY), cache);
    const first = await places.search('Kaneshie', ACCRA);
    const count = calls.length;
    // Same words, a caller a few metres away: from the cache.
    expect(await places.search('kaneshie', { latitude: 5.6039, longitude: -0.1871 })).toEqual(
      first,
    );
    expect(calls).toHaveLength(count);
    expect(cache.data.get('place-search:5.60,-0.19:kaneshie')?.ttl).toBe(600);
    expect(cache.data.get('place:ChIJkaneshie')?.ttl).toBe(86_400);
  });

  it('answers an empty list, with a warning, when Google fails', async () => {
    mockFetch(() => ({ status: 503, body: {} }));
    const cache = memoryCache();
    const places = new GooglePlacesProvider(new GoogleMapsClient(KEY), cache);
    expect(await places.search('Kaneshie', ACCRA)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 503'));
    // Search words are not logged, and a failure is not cached.
    for (const args of warn.mock.calls) expect(JSON.stringify(args)).not.toContain('Kaneshie');
    expectKeyNotLogged();
    expect(cache.data.size).toBe(0);
  });

  it('answers an empty list on a timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))),
    );
    const places = new GooglePlacesProvider(new GoogleMapsClient(KEY), memoryCache());
    expect(await places.search('Kaneshie')).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
  });

  it('leaves out a suggestion whose details fail, and keeps the rest', async () => {
    mockFetch((url) =>
      url.endsWith('/places/ChIJpolice') ? { status: 500, body: {} } : placesReply(url),
    );
    const cache = memoryCache();
    const places = new GooglePlacesProvider(new GoogleMapsClient(KEY), cache);
    expect((await places.search('Kaneshie')).map((p) => p.id)).toEqual(['ChIJkaneshie']);
    // The incomplete list is not kept; the places that answered are.
    expect(cache.data.has('place-search:-:kaneshie')).toBe(false);
    expect(cache.data.has('place:ChIJkaneshie')).toBe(true);
  });
});

describe('Google pin address', () => {
  const nearbyReply = () => ({
    status: 200,
    body: {
      places: [
        {
          displayName: { text: 'Kaneshie Market' },
          formattedAddress: 'Kaneshie Market, Kaneshie, Accra, Ghana',
          location: KANESHIE,
          addressComponents: [{ longText: 'Kaneshie', types: ['neighborhood'] }],
        },
      ],
    },
  });

  it('gives the nearest named place, at the pin, looked up once per grid cell', async () => {
    const calls = mockFetch(nearbyReply);
    const places = new GooglePlacesProvider(new GoogleMapsClient(KEY), memoryCache());
    const pin = { latitude: 5.56512, longitude: -0.23671 };
    expect(await places.reverse(pin)).toEqual({
      id: 'pin:5.56512,-0.23671',
      title: 'Kaneshie Market',
      subtitle: 'Kaneshie, Accra',
      area: 'Kaneshie',
      coord: pin,
    });
    expect(calls).toHaveLength(1);
    expectKeyInHeaderOnly(calls);
    expect(calls[0].url).toBe('https://places.googleapis.com/v1/places:searchNearby');
    expect(calls[0].headers['X-Goog-FieldMask']).toBe(NEARBY_FIELDS);
    expect(calls[0].body).toMatchObject({
      locationRestriction: { circle: { radius: 500 } },
      rankPreference: 'DISTANCE',
      maxResultCount: 1,
    });
    // A truck 100 m on, in the same cell: no new lookup.
    const next = await places.reverse({ latitude: 5.5658, longitude: -0.2361 });
    expect(next?.title).toBe('Kaneshie Market');
    expect(calls).toHaveLength(1);
  });

  it('knows nothing (and remembers it) where no place is named nearby', async () => {
    const calls = mockFetch(() => ({ status: 200, body: {} }));
    const places = new GooglePlacesProvider(new GoogleMapsClient(KEY), memoryCache());
    expect(await places.reverse(ACCRA)).toBeNull();
    expect(await places.reverse(ACCRA)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('knows nothing, with a warning, when Google fails', async () => {
    mockFetch(() => ({ status: 500, body: {} }));
    const cache = memoryCache();
    const places = new GooglePlacesProvider(new GoogleMapsClient(KEY), cache);
    expect(await places.reverse(ACCRA)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pin lookup failed'));
    expect(cache.data.size).toBe(0);
  });
});
