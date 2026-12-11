import { Logger } from '@nestjs/common';
import type { LatLng } from './geo.js';
import {
  decodePolyline,
  encodePolyline,
  lineFrom,
  lineLengthM,
  nearestOnLine,
} from './polyline.js';
import type { RoutingProvider } from './routing.js';

/**
 * Road lines for the trip maps (D-076), kept cheap.
 *
 * Each leg of a trip (the truck to the pickup, then the pickup through any stops to the
 * drop-off) is asked from the maps provider once and kept in Redis. What is left of the
 * leg is cut from that line at the spot nearest the truck, without asking again. Only when
 * the truck is more than 150 m from the line (it took another road) is the provider asked
 * again, from the truck, and at most once a minute for each trip leg. With the estimate
 * provider there are no lines: the views leave the fields out and the apps draw straight
 * segments.
 */

/** Farther than this from the line, the truck took another road: ask again. */
export const OFF_ROUTE_M = 150;
/** At most one request to the provider per trip leg in this many seconds. */
export const ASK_EVERY_S = 60;
/** How long a leg's line is kept (a leg rarely lasts longer). */
export const LEG_KEEP_S = 6 * 60 * 60;

export type LegKind = 'to_pickup' | 'in_transit';

export interface LegAsk {
  /** The booking's id. */
  tripId: string;
  /** The driver on it: a new driver starts a new line. */
  driverId: string;
  leg: LegKind;
  /** Where the leg starts when asked the first time (to the pickup: the truck). */
  start: LatLng;
  /** Stops on the way, in order (to the drop-off only). */
  via: LatLng[];
  end: LatLng;
  /** Where the truck is now, when known. */
  truck: LatLng | null;
}

export interface LegLines {
  /** The whole leg as an encoded polyline (precision 5). */
  routePolyline: string;
  /** What is left of it, from the spot on the line nearest the truck. */
  remainingPolyline: string;
  /** Metres left by road (plus the truck's distance to the line). */
  remainingM: number;
  /** Driving seconds left: the leg's driving time, scaled by the share of its distance left. */
  remainingS: number;
}

/** Minutes left on a leg with a road line (at least 1), for the trip header and lists. */
export const minutesLeft = (lines: LegLines) => Math.max(1, Math.round(lines.remainingS / 60));

/** A booking as the road lines need it. */
export interface TripStops {
  id: string;
  driverId: string | null;
  stops: { seq: number; lat: number; lng: number }[];
}

/** What is kept for a leg. */
interface Kept {
  /** Encoded polyline. */
  p: string;
  /** Metres and seconds of the whole line, from the provider. */
  m: number;
  s: number;
}

/** What road lines need from Redis (ioredis fits). */
export interface RoadCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  set(key: string, value: string, mode: 'EX', seconds: number, nx: 'NX'): Promise<unknown>;
}

export const legKey = (tripId: string, driverId: string, leg: LegKind) =>
  `road:${tripId}:${driverId}:${leg}`;

export class RoadLines {
  private readonly logger = new Logger('Maps');

  constructor(
    private readonly routing: RoutingProvider,
    private readonly cache: RoadCache,
  ) {}

  /** Whether lines can exist at all (the provider gives road shapes). */
  get enabled() {
    return this.routing.roadShapes;
  }

  /** The leg's lines, or null when there is no road line (estimate, provider or Redis down). */
  async forLeg(ask: LegAsk): Promise<LegLines | null> {
    if (!this.enabled) return null;
    const key = legKey(ask.tripId, ask.driverId, ask.leg);
    try {
      let kept = await this.read(key);
      let line = kept ? decodePolyline(kept.p) : [];
      let near = kept && ask.truck ? nearestOnLine(line, ask.truck) : null;
      const offRoute = Boolean(near && near.offM > OFF_ROUTE_M);
      if (!kept || offRoute) {
        const fresh = await this.ask(key, ask, kept && near ? { line, alongM: near.alongM } : null);
        if (fresh) {
          kept = fresh;
          line = decodePolyline(fresh.p);
          near = ask.truck ? nearestOnLine(line, ask.truck) : null;
        }
      }
      if (!kept || line.length < 2) return null;
      const rest = near ? lineFrom(line, near) : line;
      const remainingM = lineLengthM(rest) + (near?.offM ?? 0);
      return {
        routePolyline: kept.p,
        remainingPolyline: rest.length > 1 ? encodePolyline(rest) : '',
        remainingM: Math.round(remainingM),
        remainingS: kept.m > 0 ? Math.round(kept.s * Math.min(1, remainingM / kept.m)) : 0,
      };
    } catch (e) {
      this.logger.warn(`Road line unavailable (${String(e)})`);
      return null;
    }
  }

  /**
   * The lines of the leg a trip is on: the truck to the pickup, or the pickup through the
   * stops to the drop-off. Null without a driver, or without the truck's position on the
   * way to the pickup.
   */
  forTrip(b: TripStops, stage: LegKind, truck: LatLng | null): Promise<LegLines | null> {
    if (!b.driverId || !this.enabled) return Promise.resolve(null);
    const s = [...b.stops].sort((x, y) => x.seq - y.seq);
    const at = (x: { lat: number; lng: number }) => ({ latitude: x.lat, longitude: x.lng });
    const pickup = at(s[0]);
    if (stage === 'to_pickup') {
      if (!truck) return Promise.resolve(null);
      return this.forLeg({
        tripId: b.id,
        driverId: b.driverId,
        leg: stage,
        start: truck,
        via: [],
        end: pickup,
        truck,
      });
    }
    return this.forLeg({
      tripId: b.id,
      driverId: b.driverId,
      leg: stage,
      start: pickup,
      via: s.slice(1, -1).map(at),
      end: at(s[s.length - 1]),
      truck,
    });
  }

  /** A leg's line when one is kept already; never asks the provider (staff pages). */
  async keptLine(tripId: string, driverId: string, leg: LegKind): Promise<string | null> {
    if (!this.enabled) return null;
    try {
      return (await this.read(legKey(tripId, driverId, leg)))?.p ?? null;
    } catch {
      return null;
    }
  }

  private async read(key: string): Promise<Kept | null> {
    const hit = await this.cache.get(key);
    if (!hit) return null;
    const kept = JSON.parse(hit) as Kept;
    return typeof kept.p === 'string' && kept.p ? kept : null;
  }

  /**
   * Asks the provider for the leg, at most once a minute per trip leg (also when it fails,
   * so a provider that is down is not asked on every screen refresh). `old` is the kept
   * line the truck left: the new line starts at the truck and keeps the stops still ahead.
   */
  private async ask(
    key: string,
    ask: LegAsk,
    old: { line: LatLng[]; alongM: number } | null,
  ): Promise<Kept | null> {
    const allowed = await this.cache.set(`${key}:asked`, '1', 'EX', ASK_EVERY_S, 'NX');
    if (allowed !== 'OK') return null;
    const from = old || ask.leg === 'to_pickup' ? (ask.truck ?? ask.start) : ask.start;
    const via = old
      ? ask.via.filter((s) => (nearestOnLine(old.line, s)?.alongM ?? 0) > old.alongM)
      : ask.via;
    const shape = await this.routing.shape([from, ...via, ask.end]);
    if (!shape) return null;
    const kept: Kept = { p: shape.polyline, m: shape.distanceM, s: shape.durationS };
    await this.cache.set(key, JSON.stringify(kept), 'EX', LEG_KEEP_S);
    return kept;
  }
}
