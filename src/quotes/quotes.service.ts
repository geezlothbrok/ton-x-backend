import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { apiError } from '../common/api-error.js';
import { DiscountsService } from '../discounts/discounts.service.js';
import { EligibilityService, journeyOf } from '../eligibility/eligibility.service.js';
import { SAME_PLACE_KM, straightKm, type LatLng } from '../maps/geo.js';
import { RoutingProvider, type Route } from '../maps/routing.js';
import { toCedis, wholeCedis } from '../pricing/money.js';
import { PricingService } from '../pricing/pricing.service.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { REDIS } from '../redis/redis.module.js';
import type { QuoteBody } from './quotes.schemas.js';
import { LateFeesService } from '../money/late-fees.service.js';
import { SettingsService } from '../settings/settings.service.js';

/** A booking can use a quote's prices for this long (D-049). */
export const QUOTE_SECONDS = 15 * 60;
/**
 * Road routes (with their road line) are kept this long, so moving a pin back and forth
 * costs one lookup.
 */
const ROUTE_SECONDS = 10 * 60;
/**
 * An estimate is kept only a minute: with Google it means Google did not answer, and the
 * next quote should ask again rather than repeat the guess for 10 minutes.
 */
const ESTIMATE_SECONDS = 60;
/** Quotes per customer per 10 minutes: every pin move asks again. */
const QUOTES_PER_10_MIN = 120;

/** What a booking needs from its quote (step 2), kept in Redis until it expires. */
export interface SavedQuote {
  userId: string;
  body: QuoteBody;
  distanceKm: number;
  durationMin: number;
  estimate: boolean;
  /** Pesewas, per truck type id. */
  prices: Record<string, { totalP: number; baseP: number; distanceP: number; helpersP: number }>;
  feeBasisPoints: number;
  pricingAt: string;
}

const pointKey = (p: LatLng) => `${p.latitude.toFixed(4)},${p.longitude.toFixed(4)}`;

/**
 * Fares (CQuote, CReview; D-049). The server works out every fare from the saved prices
 * and a road route; the app only shows it. Fare = base + price per km × whole km +
 * helpers, rounded to whole cedis for cash. Busy-time prices wait for dispatch (step 3).
 */
@Injectable()
export class QuotesService {
  constructor(
    private readonly routing: RoutingProvider,
    private readonly pricing: PricingService,
    private readonly limits: RateLimitService,
    private readonly eligibility: EligibilityService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly discounts: DiscountsService,
    private readonly settings: SettingsService,
    private readonly lateFees: LateFeesService,
  ) {}

  async quote(userId: string, body: QuoteBody) {
    const hit = await this.limits.hit(`quote:${userId}`, QUOTES_PER_10_MIN, 600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_QUOTES', { retryAfter: hit.retryAfterSec });

    // Settings: a region staff turned off takes no bookings (D-037).
    const closed = await this.settings.closedRegionAt(body.pickup.latitude, body.pickup.longitude);
    if (closed) throw apiError(422, 'REGION_CLOSED', { region: closed });

    const points = [body.pickup, ...body.stops, body.dropoff];
    // Every place on the pickup's spot: nothing to carry anywhere. A round trip through a
    // stop (back to the pickup) is still a trip.
    if (points.every((p) => straightKm(body.pickup, p) < SAME_PLACE_KM))
      throw apiError(422, 'SAME_PLACE');
    const route = await this.routeFor(points);
    const distanceKm = Math.max(1, Math.round(route.distanceM / 1000));
    const durationMin = Math.max(5, Math.round(route.durationS / 60));
    const { rules, types } = await this.pricing.forQuotes();

    const helpersP = rules.helperEachP * body.helpers;
    const prices: SavedQuote['prices'] = {};
    for (const t of types) {
      const distanceP = t.perKmP * distanceKm;
      prices[t.id] = {
        totalP: wholeCedis(t.baseP + distanceP + helpersP),
        baseP: t.baseP,
        distanceP,
        helpersP,
      };
    }

    const verdicts = await this.eligibility.forTypes(
      types.map((t) => t.id),
      journeyOf(distanceKm, durationMin, body.goods),
    );

    const quoteId = `q_${randomBytes(12).toString('base64url')}`;
    const saved: SavedQuote = {
      userId,
      body,
      distanceKm,
      durationMin,
      estimate: route.estimate,
      prices,
      feeBasisPoints: rules.feeBasisPoints,
      pricingAt: rules.updatedAt.toISOString(),
    };
    await this.redis.set(`quote:${quoteId}`, JSON.stringify(saved), 'EX', QUOTE_SECONDS);
    // Staff discounts waiting for the next trip (D-033); the booking checks them again.
    const discount = await this.discounts.summary(userId);
    const lateFeeP = await this.lateFees.pendingP(userId);

    return {
      quoteId,
      expiresAt: new Date(Date.now() + QUOTE_SECONDS * 1000).toISOString(),
      distanceKm,
      durationMin,
      estimate: route.estimate,
      // Google's road line came with the distance, in the same request (D-076).
      ...(route.polyline && { routePolyline: route.polyline }),
      prices: Object.fromEntries(
        Object.entries(prices).map(([id, p]) => [
          id,
          {
            total: toCedis(p.totalP),
            baseFare: toCedis(p.baseP),
            distanceFare: toCedis(p.distanceP),
            helpersFare: toCedis(p.helpersP),
            eligible: verdicts[id]?.eligible ?? false,
            ...(verdicts[id]?.reason && { reason: verdicts[id].reason }),
          },
        ]),
      ),
      ...(discount && { discount: { amount: toCedis(discount.amountP), label: discount.label } }),
      ...(lateFeeP > 0 && { lateFee: toCedis(lateFeeP) }),
    };
  }

  /**
   * One truck type's price on a route, for staff booking for a caller (D-040). Nothing is
   * saved: the booking works the price out again and compares `priceVersion`, which
   * changes when any price used here is saved. Null when the type cannot be booked.
   */
  async priceFor(points: LatLng[], typeId: string, helpers: number) {
    const route = await this.routeFor(points);
    const distanceKm = Math.max(1, Math.round(route.distanceM / 1000));
    const durationMin = Math.max(5, Math.round(route.durationS / 60));
    const { rules, types } = await this.pricing.forQuotes();
    const t = types.find((x) => x.id === typeId);
    if (!t) return null;
    const helpersP = rules.helperEachP * helpers;
    const distanceP = t.perKmP * distanceKm;
    const priceVersion = createHash('sha256')
      .update([t.baseP, t.perKmP, rules.helperEachP, rules.feeBasisPoints].join(':'))
      .digest('hex')
      .slice(0, 16);
    return {
      distanceKm,
      durationMin,
      estimate: route.estimate,
      baseP: t.baseP,
      perKmP: t.perKmP,
      distanceP,
      helperEachP: rules.helperEachP,
      helpersP,
      totalP: wholeCedis(t.baseP + distanceP + helpersP),
      feeBasisPoints: rules.feeBasisPoints,
      priceVersion,
    };
  }

  /** A saved quote, only for the customer it was made for. */
  async saved(userId: string, quoteId: string): Promise<SavedQuote | null> {
    const raw = await this.redis.get(`quote:${quoteId}`);
    if (!raw) return null;
    const q = JSON.parse(raw) as SavedQuote;
    return q.userId === userId ? q : null;
  }

  private async routeFor(points: LatLng[]): Promise<Route> {
    const key = `route:${points.map(pointKey).join('|')}`;
    const cached = await this.redis.get(key);
    if (cached) return JSON.parse(cached) as Route;
    const route = await this.routing.route(points);
    await this.redis.set(
      key,
      JSON.stringify(route),
      'EX',
      route.estimate ? ESTIMATE_SECONDS : ROUTE_SECONDS,
    );
    return route;
  }
}
