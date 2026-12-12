import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { DiscountsService } from '../discounts/discounts.service.js';
import type { EligibilityService } from '../eligibility/eligibility.service.js';
import { GoogleMapsClient, GoogleRoutingProvider, SHAPE_FIELDS } from '../maps/google.js';
import { EstimateRoutingProvider, type RoutingProvider } from '../maps/routing.js';
import type { PricingService } from '../pricing/pricing.service.js';
import type { RateLimitService } from '../rate-limit/rate-limit.service.js';
import type { LateFeesService } from '../money/late-fees.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import { QuotesService } from './quotes.service.js';

/** Looks like a key; not a real one. */
const KEY = `AIza${'x'.repeat(35)}`;
const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const BODY = { pickup: ABOSSEY, dropoff: COMMUNITY_1, stops: [], helpers: 0 };
/** A real encoded polyline (precision 5), as Google sends it. */
const LINE = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';

/** An in-memory Redis with what the quotes use (get, set with EX). */
function memoryRedis() {
  const data = new Map<string, string>();
  return {
    data,
    redis: {
      get: (k: string) => Promise.resolve(data.get(k) ?? null),
      set: (k: string, v: string) => {
        data.set(k, v);
        return Promise.resolve('OK');
      },
    } as unknown as Redis,
  };
}

function service(routing: RoutingProvider) {
  const { data, redis } = memoryRedis();
  const quotes = new QuotesService(
    routing,
    {
      forQuotes: () =>
        Promise.resolve({
          rules: { helperEachP: 5_000, feeBasisPoints: 1_500, updatedAt: new Date() },
          types: [{ id: 'kia', baseP: 8_000, perKmP: 900 }],
        }),
    } as unknown as PricingService,
    {
      hit: () => Promise.resolve({ allowed: true, retryAfterSec: 0 }),
    } as unknown as RateLimitService,
    {
      forTypes: () => Promise.resolve({ kia: { eligible: true } }),
    } as unknown as EligibilityService,
    redis,
    { summary: () => Promise.resolve(null) } as unknown as DiscountsService,
    { closedRegionAt: () => Promise.resolve(null) } as unknown as SettingsService,
    { pendingP: () => Promise.resolve(0) } as unknown as LateFeesService,
  );
  return { quotes, data };
}

/** A stand-in for fetch answering every Routes request with `body`; counts requests. */
function mockRoutes(status: number, body: unknown) {
  const fn = vi.fn((_url: string, _init: RequestInit) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
  vi.stubGlobal('fetch', fn);
  return fn;
}

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('QuotesService road line (D-076)', () => {
  it('sends Google’s road line with the quote, from the one request that measured the road', async () => {
    const fetchFn = mockRoutes(200, {
      routes: [{ distanceMeters: 30_600, duration: '3300s', polyline: { encodedPolyline: LINE } }],
    });
    const { quotes, data } = service(new GoogleRoutingProvider(new GoogleMapsClient(KEY)));

    const q = await quotes.quote('user-1', BODY);
    expect(q).toMatchObject({ distanceKm: 31, durationMin: 55, estimate: false });
    expect(q.routePolyline).toBe(LINE);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const init = fetchFn.mock.calls[0][1];
    expect((init.headers as Record<string, string>)['X-Goog-FieldMask']).toBe(SHAPE_FIELDS);

    // The same route again (a pin moved back): the kept route has the line, no new request.
    const again = await quotes.quote('user-1', BODY);
    expect(again.routePolyline).toBe(LINE);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // The saved quote the booking reads stays as it was: no line in it.
    expect(JSON.parse(data.get(`quote:${q.quoteId}`)!)).not.toHaveProperty('routePolyline');
  });

  it('leaves the line out when Google fails, and the quote goes through on the estimate', async () => {
    mockRoutes(500, { error: { status: 'INTERNAL' } });
    const { quotes } = service(new GoogleRoutingProvider(new GoogleMapsClient(KEY)));
    const q = await quotes.quote('user-1', BODY);
    expect(q.estimate).toBe(true);
    expect(q).not.toHaveProperty('routePolyline');
  });

  it('leaves the line out with the estimate provider', async () => {
    const fetchFn = mockRoutes(200, {});
    const { quotes } = service(new EstimateRoutingProvider());
    const q = await quotes.quote('user-1', BODY);
    expect(q).toMatchObject({ distanceKm: 31, durationMin: 55, estimate: true });
    expect(q).not.toHaveProperty('routePolyline');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
