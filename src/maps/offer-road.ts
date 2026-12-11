import { Logger } from '@nestjs/common';
import type { LatLng } from './geo.js';
import { LEG_KEEP_S, legKey, type RoadCache } from './road-lines.js';
import type { RoadShape, RoutingProvider } from './routing.js';

/**
 * The road from the driver to the pickup on a load offer (D-079): "18 min to pickup".
 *
 * One request to the maps provider per offer at most, started when the offer is made
 * (`warm`, after dispatch saves it), so the driver's first look at the offer is usually
 * instant. The answer is kept in Redis for the offer's life under the offer's id, and a
 * failed answer is kept too, so a provider that is down is not asked again for that offer.
 * The offer screen never waits longer than OFFER_WAIT_MS: without an answer by then it
 * shows the estimate (the next refresh of the screen picks the road up). With the estimate
 * provider, or when Redis is down, there is no road line and the estimate stays.
 *
 * When the driver accepts, the line becomes the trip's first leg line (`handOver`), so the
 * trip map does not ask the provider again for the same road.
 */

/** The longest the offer screen waits for the provider's answer. */
export const OFFER_WAIT_MS = 1_500;
/** How often a waiting screen looks again while another API copy asks the provider. */
const LOOK_EVERY_MS = 150;

export interface OfferAsk {
  offerId: string;
  /** Where the truck is (when the offer was made, or now). */
  from: LatLng;
  /** The pickup. */
  to: LatLng;
  /** How long the offer can still be looked at, in seconds (the cache keeps it this long). */
  keepS: number;
}

export const offerKey = (offerId: string) => `offer-road:${offerId}`;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The answer by `ms`, or null when it is not there yet (the request carries on). */
async function within<T>(p: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

export class OfferRoads {
  private readonly logger = new Logger('Maps');
  /** Requests running in this API copy, by offer id. */
  private readonly running = new Map<string, Promise<RoadShape | null>>();

  constructor(
    private readonly routing: RoutingProvider,
    private readonly cache: RoadCache,
    private readonly waitMs = OFFER_WAIT_MS,
  ) {}

  /** Whether road lines can exist at all (the provider gives road shapes). */
  get enabled() {
    return this.routing.roadShapes;
  }

  /** Asks the provider now, when the offer is made. Never throws, never waits. */
  warm(ask: OfferAsk): void {
    if (!this.enabled) return;
    this.start(ask).catch((e) => this.logger.warn(`Offer road unavailable (${String(e)})`));
  }

  /**
   * The road to the pickup for the offer screen, or null (estimate provider, provider or
   * Redis down, or no answer within OFFER_WAIT_MS).
   */
  async forOffer(ask: OfferAsk): Promise<RoadShape | null> {
    if (!this.enabled) return null;
    try {
      const here = this.running.get(ask.offerId);
      if (here) return await within(here, this.waitMs);
      const kept = await this.read(ask.offerId);
      if (kept !== undefined) return kept;
      const started = await this.start(ask);
      if (started) return await within(started.request, this.waitMs);
      return await this.lookUntil(ask.offerId, Date.now() + this.waitMs);
    } catch (e) {
      this.logger.warn(`Offer road unavailable (${String(e)})`);
      return null;
    }
  }

  /**
   * The driver accepted: the offer's road becomes the trip's line to the pickup (D-076),
   * unless the trip has one already. Never throws.
   */
  async handOver(offerId: string, tripId: string, driverId: string): Promise<void> {
    if (!this.enabled) return;
    try {
      const kept = await this.read(offerId);
      if (!kept) return;
      const line = { p: kept.polyline, m: kept.distanceM, s: kept.durationS };
      await this.cache.set(
        legKey(tripId, driverId, 'to_pickup'),
        JSON.stringify(line),
        'EX',
        LEG_KEEP_S,
        'NX',
      );
    } catch (e) {
      this.logger.warn(`Offer road not handed to the trip (${String(e)})`);
    }
  }

  /** Kept answer: the road, null when the provider gave none, undefined when not asked yet. */
  private async read(offerId: string): Promise<RoadShape | null | undefined> {
    const hit = await this.cache.get(offerKey(offerId));
    if (!hit) return undefined;
    const k = JSON.parse(hit) as { p?: string; m?: number; s?: number };
    return typeof k.p === 'string' && k.p
      ? { polyline: k.p, distanceM: k.m ?? 0, durationS: k.s ?? 0 }
      : null;
  }

  /**
   * Starts the one request for this offer; null when it was already asked (here or by
   * another API copy). The request never fails: no answer is null.
   */
  private async start(ask: OfferAsk): Promise<{ request: Promise<RoadShape | null> } | null> {
    const key = offerKey(ask.offerId);
    const keepS = Math.max(1, Math.ceil(ask.keepS));
    const allowed = await this.cache.set(`${key}:asked`, '1', 'EX', keepS, 'NX');
    if (allowed !== 'OK') return null;
    const request = this.routing
      .shape([ask.from, ask.to])
      .then(async (shape) => {
        const kept = shape ? { p: shape.polyline, m: shape.distanceM, s: shape.durationS } : {};
        await this.cache.set(key, JSON.stringify(kept), 'EX', keepS);
        return shape;
      })
      .catch((e: unknown) => {
        this.logger.warn(`Offer road unavailable (${String(e)})`);
        return null;
      })
      .finally(() => this.running.delete(ask.offerId));
    this.running.set(ask.offerId, request);
    return { request };
  }

  /** Another API copy is asking: look in Redis until its answer is there or time is up. */
  private async lookUntil(offerId: string, until: number): Promise<RoadShape | null> {
    while (Date.now() + LOOK_EVERY_MS <= until) {
      await sleep(LOOK_EVERY_MS);
      const kept = await this.read(offerId);
      if (kept !== undefined) return kept;
    }
    return null;
  }
}
