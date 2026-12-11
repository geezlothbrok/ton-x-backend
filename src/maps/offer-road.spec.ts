import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LatLng } from './geo.js';
import { GoogleMapsClient, GoogleRoutingProvider, SHAPE_FIELDS } from './google.js';
import { OfferRoads, offerKey, type OfferAsk } from './offer-road.js';
import { encodePolyline } from './polyline.js';
import { LEG_KEEP_S, RoadLines, legKey, type RoadCache } from './road-lines.js';
import { EstimateRoutingProvider, RoutingProvider, type RoadShape, type Route } from './routing.js';

const TRUCK = { latitude: 5.55, longitude: -0.2 };
const PICKUP = { latitude: 5.57, longitude: -0.18 };
const LINE = encodePolyline([TRUCK, { latitude: 5.55, longitude: -0.18 }, PICKUP]);

/** A provider with road lines whose answer the test lets through when it wants. */
class FakeRoads extends RoutingProvider {
  override readonly roadShapes = true;
  asked: LatLng[][] = [];
  fail = false;
  private release: (() => void) | null = null;
  hold = false;
  route(): Promise<Route> {
    return Promise.resolve({ distanceM: 0, durationS: 0, estimate: false });
  }
  override async shape(points: LatLng[]): Promise<RoadShape | null> {
    this.asked.push(points);
    if (this.hold) await new Promise<void>((r) => (this.release = r));
    if (this.fail) return null;
    return { polyline: LINE, distanceM: 5_240, durationS: 1_075 };
  }
  answer() {
    this.release?.();
  }
}

/** An in-memory Redis with expiry by a fake clock, and SET … NX. */
function memoryRedis(now: () => number) {
  const data = new Map<string, { value: string; until: number }>();
  let down = false;
  const live = (k: string) => {
    const e = data.get(k);
    return e && e.until > now() ? e.value : null;
  };
  const cache = {
    data,
    goDown: () => (down = true),
    get: (k: string) => (down ? Promise.reject(new Error('down')) : Promise.resolve(live(k))),
    set: (k: string, value: string, _mode: 'EX', seconds: number, nx?: 'NX') => {
      if (down) return Promise.reject(new Error('down'));
      if (nx && live(k) !== null) return Promise.resolve(null);
      data.set(k, { value, until: now() + seconds * 1000 });
      return Promise.resolve('OK');
    },
  };
  return cache as typeof cache & RoadCache;
}

const ask = (over: Partial<OfferAsk> = {}): OfferAsk => ({
  offerId: 'offer-1',
  from: TRUCK,
  to: PICKUP,
  keepS: 83,
  ...over,
});

/** Lets started requests settle. */
const settle = () => new Promise((r) => setTimeout(r, 0));

let clock = 0;
let roads: FakeRoads;
let redis: ReturnType<typeof memoryRedis>;
let offers: OfferRoads;
beforeEach(() => {
  clock = 1_000_000;
  roads = new FakeRoads();
  redis = memoryRedis(() => clock);
  offers = new OfferRoads(roads, redis, 200);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the road to the pickup on an offer (D-079)', () => {
  it('asks once when the offer is made and keeps the answer for the offer’s life', async () => {
    offers.warm(ask());
    await settle();
    expect(roads.asked).toEqual([[TRUCK, PICKUP]]);
    const kept = redis.data.get(offerKey('offer-1'))!;
    expect(kept.until - clock).toBe(83_000);

    // The screen polls every 2 seconds: never asked again for this offer.
    for (let i = 0; i < 5; i++) {
      const road = await offers.forOffer(ask({ from: { latitude: 5.551, longitude: -0.2 } }));
      expect(road).toEqual({ polyline: LINE, distanceM: 5_240, durationS: 1_075 });
    }
    expect(roads.asked).toHaveLength(1);

    // Another offer is another road.
    await offers.forOffer(ask({ offerId: 'offer-2' }));
    expect(roads.asked).toHaveLength(2);
  });

  it('asks from the screen when the offer was not warmed', async () => {
    expect(await offers.forOffer(ask())).not.toBeNull();
    expect(roads.asked).toHaveLength(1);
  });

  it('waits for the request already running rather than asking again', async () => {
    roads.hold = true;
    offers.warm(ask());
    await settle();
    const looking = offers.forOffer(ask());
    roads.answer();
    expect((await looking)?.distanceM).toBe(5_240);
    expect(roads.asked).toHaveLength(1);
  });

  it('never keeps the screen waiting: the estimate when Google is slow, the road next time', async () => {
    roads.hold = true;
    const started = Date.now();
    expect(await offers.forOffer(ask())).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    // The answer still arrives and is kept for the next refresh.
    roads.answer();
    await settle();
    expect(await offers.forOffer(ask())).not.toBeNull();
    expect(roads.asked).toHaveLength(1);
  });

  it('reads the answer another API copy is getting', async () => {
    // Another copy took the ask and saves its answer while this one looks.
    await redis.set(`${offerKey('offer-1')}:asked`, '1', 'EX', 83, 'NX');
    setTimeout(() => {
      void redis.set(offerKey('offer-1'), JSON.stringify({ p: LINE, m: 900, s: 120 }), 'EX', 83);
    }, 20);
    const road = await offers.forOffer(ask());
    expect(road).toEqual({ polyline: LINE, distanceM: 900, durationS: 120 });
    expect(roads.asked).toHaveLength(0);
  });

  it('does not ask again for the offer after Google failed', async () => {
    roads.fail = true;
    expect(await offers.forOffer(ask())).toBeNull();
    roads.fail = false;
    expect(await offers.forOffer(ask())).toBeNull();
    expect(roads.asked).toHaveLength(1);
  });

  it('gives nothing, and never asks, with the estimate or without Redis', async () => {
    const estimate = new OfferRoads(new EstimateRoutingProvider(), redis);
    estimate.warm(ask());
    expect(await estimate.forOffer(ask())).toBeNull();
    expect(redis.data.size).toBe(0);

    redis.goDown();
    offers.warm(ask());
    await settle();
    expect(await offers.forOffer(ask())).toBeNull();
    expect(roads.asked).toHaveLength(0);
  });

  it('hands the line to the trip on accept, so the trip map does not ask again', async () => {
    offers.warm(ask());
    await settle();
    await offers.handOver('offer-1', 'trip-1', 'driver-1');
    const leg = redis.data.get(legKey('trip-1', 'driver-1', 'to_pickup'))!;
    expect(JSON.parse(leg.value)).toEqual({ p: LINE, m: 5_240, s: 1_075 });
    expect(leg.until - clock).toBe(LEG_KEEP_S * 1000);

    const lines = new RoadLines(roads, redis);
    const got = await lines.forLeg({
      tripId: 'trip-1',
      driverId: 'driver-1',
      leg: 'to_pickup',
      start: TRUCK,
      via: [],
      end: PICKUP,
      truck: TRUCK,
    });
    expect(got?.routePolyline).toBe(LINE);
    expect(roads.asked).toHaveLength(1);

    // Nothing to hand over without a road.
    await offers.handOver('offer-9', 'trip-9', 'driver-9');
    expect(redis.data.has(legKey('trip-9', 'driver-9', 'to_pickup'))).toBe(false);
    // A trip line already there is kept.
    const other = JSON.stringify({ p: 'other', m: 1, s: 1 });
    await redis.set(legKey('trip-2', 'driver-1', 'to_pickup'), other, 'EX', 60);
    await offers.handOver('offer-1', 'trip-2', 'driver-1');
    expect(redis.data.get(legKey('trip-2', 'driver-1', 'to_pickup'))!.value).toBe(other);
  });

  it('asks Google’s Routes API (Essentials fields, no traffic) from the truck to the pickup', async () => {
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] =
      [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        calls.push({
          url,
          headers: init.headers as Record<string, string>,
          body: JSON.parse(init.body as string) as Record<string, unknown>,
        });
        return Promise.resolve(
          new Response(
            JSON.stringify({
              routes: [
                { distanceMeters: 5_240, duration: '1075s', polyline: { encodedPolyline: LINE } },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }),
    );
    const google = new OfferRoads(
      new GoogleRoutingProvider(new GoogleMapsClient(`AIza${'x'.repeat(35)}`)),
      redis,
    );
    const road = await google.forOffer(ask());
    expect(road).toEqual({ polyline: LINE, distanceM: 5_240, durationS: 1_075 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    expect(calls[0].headers['X-Goog-FieldMask']).toBe(SHAPE_FIELDS);
    expect(calls[0].body).toMatchObject({
      origin: { location: { latLng: TRUCK } },
      destination: { location: { latLng: PICKUP } },
      routingPreference: 'TRAFFIC_UNAWARE',
    });
    await google.forOffer(ask());
    expect(calls).toHaveLength(1);
  });

  it('falls back when Google refuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 500 }))),
    );
    const google = new OfferRoads(
      new GoogleRoutingProvider(new GoogleMapsClient(`AIza${'x'.repeat(35)}`)),
      redis,
    );
    expect(await google.forOffer(ask())).toBeNull();
    expect(JSON.parse(redis.data.get(offerKey('offer-1'))!.value)).toEqual({});
  });
});
