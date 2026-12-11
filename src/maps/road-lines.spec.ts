import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LatLng } from './geo.js';
import { decodePolyline, encodePolyline } from './polyline.js';
import {
  ASK_EVERY_S,
  LEG_KEEP_S,
  RoadLines,
  minutesLeft,
  legKey,
  type LegAsk,
  type RoadCache,
} from './road-lines.js';
import { EstimateRoutingProvider, RoutingProvider, type RoadShape, type Route } from './routing.js';

/** An L-shaped road in Accra: 1 km east, then 1 km north. */
const A = { latitude: 5.55, longitude: -0.2 };
const B = { latitude: 5.55, longitude: -0.19097 };
const C = { latitude: 5.55904, longitude: -0.19097 };
const STOP = { latitude: 5.555, longitude: -0.19097 };

/** A routing provider with road lines that answers a straight line through the points. */
class FakeRoads extends RoutingProvider {
  override readonly roadShapes = true;
  asked: LatLng[][] = [];
  fail = false;
  route(): Promise<Route> {
    return Promise.resolve({ distanceM: 0, durationS: 0, estimate: false });
  }
  override shape(points: LatLng[]): Promise<RoadShape | null> {
    this.asked.push(points);
    if (this.fail) return Promise.resolve(null);
    // The whole road for the first ask from A; otherwise straight through the points.
    const line = points[0] === A && points[points.length - 1] === C ? [A, B, C] : points;
    return Promise.resolve({ polyline: encodePolyline(line), distanceM: 2000, durationS: 300 });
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

const ask = (over: Partial<LegAsk> = {}): LegAsk => ({
  tripId: 'trip-1',
  driverId: 'driver-1',
  leg: 'in_transit',
  start: A,
  via: [],
  end: C,
  truck: A,
  ...over,
});

let clock = 0;
let roads: FakeRoads;
let redis: ReturnType<typeof memoryRedis>;
let lines: RoadLines;
beforeEach(() => {
  clock = 1_000_000;
  roads = new FakeRoads();
  redis = memoryRedis(() => clock);
  lines = new RoadLines(roads, redis);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('road lines for trip maps (D-076)', () => {
  it('asks once per leg and keeps the line in Redis for 6 hours', async () => {
    const first = await lines.forLeg(ask());
    expect(first?.routePolyline).toBe(encodePolyline([A, B, C]));
    expect(roads.asked).toEqual([[A, C]]);
    const kept = redis.data.get(legKey('trip-1', 'driver-1', 'in_transit'))!;
    expect(kept.until - clock).toBe(LEG_KEEP_S * 1000);

    // Later views, and the truck moving along the road, do not ask again.
    clock += 10 * 60_000;
    const later = await lines.forLeg(ask({ truck: { latitude: 5.5501, longitude: -0.195 } }));
    expect(later?.routePolyline).toBe(first?.routePolyline);
    expect(roads.asked).toHaveLength(1);
  });

  it('cuts what is left from the spot nearest the truck', async () => {
    // 20 m north of the road, 500 m along it.
    const truck = { latitude: 5.55 + 20 / 111_320, longitude: -0.2 + 500 / 110_800 };
    const got = await lines.forLeg(ask({ truck }));
    const rest = decodePolyline(got!.remainingPolyline);
    expect(rest[0].latitude).toBeCloseTo(5.55, 4);
    expect(rest[0].longitude).toBeCloseTo(truck.longitude, 4);
    expect(rest.slice(1)).toEqual([B, C]);
    // About 500 m of the first side and 1 km of the second, plus 20 m to the road.
    expect(got!.remainingM).toBeGreaterThan(1500);
    expect(got!.remainingM).toBeLessThan(1550);
  });

  it('scales Google’s driving time by the share of the road left', async () => {
    // The fake leg is 2000 m and 300 s; at the corner about half is left.
    const got = await lines.forLeg(ask({ truck: B }));
    expect(got!.remainingS).toBeGreaterThan(145);
    expect(got!.remainingS).toBeLessThan(155);
    expect(minutesLeft(got!)).toBe(3);
    // Never less than a minute while the truck is on the way.
    const end = await lines.forLeg(ask({ truck: C }));
    expect(minutesLeft(end!)).toBe(1);
  });

  it('works out the leg from a booking: the drive to the pickup, then through the stops', async () => {
    const trip = {
      id: 'trip-9',
      driverId: 'driver-9',
      stops: [
        { seq: 2, lat: C.latitude, lng: C.longitude },
        { seq: 0, lat: A.latitude, lng: A.longitude },
        { seq: 1, lat: STOP.latitude, lng: STOP.longitude },
      ],
    };
    const truck = { latitude: 5.54, longitude: -0.21 };
    await lines.forTrip(trip, 'to_pickup', truck);
    expect(roads.asked[0]).toEqual([truck, A]);
    await lines.forTrip(trip, 'in_transit', A);
    expect(roads.asked[1]).toEqual([A, STOP, C]);
    // No driver, or no truck position on the way to the pickup: nothing to draw.
    expect(await lines.forTrip({ ...trip, driverId: null }, 'in_transit', A)).toBeNull();
    expect(await lines.forTrip(trip, 'to_pickup', null)).toBeNull();
  });

  it('asks again from the truck when it is more than 150 m off the line, once a minute', async () => {
    await lines.forLeg(ask());
    clock += ASK_EVERY_S * 1000 + 1;
    const away = { latitude: 5.553, longitude: -0.196 }; // about 330 m north of the road
    const rerouted = await lines.forLeg(ask({ truck: away }));
    expect(roads.asked[1]).toEqual([away, C]);
    expect(decodePolyline(rerouted!.routePolyline)[0]).toEqual(away);

    // Still off the new line 10 s later: no new ask within the minute.
    clock += 10_000;
    const further = { latitude: 5.556, longitude: -0.199 };
    const kept = await lines.forLeg(ask({ truck: further }));
    expect(roads.asked).toHaveLength(2);
    // What is left is still cut from the kept line (the app joins the truck to it).
    expect(kept?.routePolyline).toBe(rerouted?.routePolyline);
    expect(kept?.remainingPolyline).toBeTruthy();

    clock += ASK_EVERY_S * 1000;
    await lines.forLeg(ask({ truck: further }));
    expect(roads.asked).toHaveLength(3);
  });

  it('keeps only the stops still ahead when it asks again', async () => {
    await lines.forLeg(ask({ via: [STOP] }));
    // The first ask goes through the stop (straight here: A, STOP, C).
    expect(roads.asked[0]).toEqual([A, STOP, C]);
    clock += ASK_EVERY_S * 1000 + 1;
    // Off the road before the stop: the stop is kept.
    const early = { latitude: 5.5525, longitude: -0.1995 };
    await lines.forLeg(ask({ via: [STOP], truck: early }));
    expect(roads.asked[1]).toEqual([early, STOP, C]);
  });

  it('drops stops already passed when it asks again', async () => {
    await lines.forLeg(ask({ via: [STOP], start: A, end: C }));
    clock += ASK_EVERY_S * 1000 + 1;
    // Past the stop, then off the road.
    const late = { latitude: 5.5585, longitude: -0.193 };
    await lines.forLeg(ask({ via: [STOP], truck: late }));
    expect(roads.asked[1]).toEqual([late, C]);
  });

  it('asks the drive to the pickup from the truck', async () => {
    const truck = { latitude: 5.54, longitude: -0.21 };
    await lines.forLeg(ask({ leg: 'to_pickup', start: truck, end: A, truck }));
    expect(roads.asked[0]).toEqual([truck, A]);
    // A new driver starts a new line.
    await lines.forLeg(
      ask({ leg: 'to_pickup', driverId: 'driver-2', start: truck, end: A, truck }),
    );
    expect(roads.asked).toHaveLength(2);
  });

  it('does not ask again within a minute after the provider failed', async () => {
    roads.fail = true;
    expect(await lines.forLeg(ask())).toBeNull();
    expect(await lines.forLeg(ask())).toBeNull();
    expect(roads.asked).toHaveLength(1);
    roads.fail = false;
    clock += ASK_EVERY_S * 1000 + 1;
    expect(await lines.forLeg(ask())).not.toBeNull();
  });

  it('gives nothing, and never asks, with the estimate or without Redis', async () => {
    const estimate = new RoadLines(new EstimateRoutingProvider(), redis);
    expect(estimate.enabled).toBe(false);
    expect(await estimate.forLeg(ask())).toBeNull();
    expect(redis.data.size).toBe(0);

    redis.goDown();
    expect(await lines.forLeg(ask())).toBeNull();
    expect(roads.asked).toHaveLength(0);
  });

  it('staff pages read a kept line and never ask', async () => {
    expect(await lines.keptLine('trip-1', 'driver-1', 'in_transit')).toBeNull();
    expect(roads.asked).toHaveLength(0);
    await lines.forLeg(ask());
    expect(await lines.keptLine('trip-1', 'driver-1', 'in_transit')).toBe(
      encodePolyline([A, B, C]),
    );
  });
});
