import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { apiError } from '../common/api-error.js';
import { PrismaService } from '../database/prisma.service.js';
import type { LatLng } from '../maps/geo.js';
import { PlacesProvider } from '../maps/places.js';
import { FeesLedger } from '../money/fees-ledger.service.js';
import { netKeepP, ymd } from '../money/ledger.rules.js';
import { toCedis } from '../pricing/money.js';
import { REDIS } from '../redis/redis.module.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { DispatchService } from './dispatch.service.js';
import {
  FRESH_SECONDS,
  JUMPS_TO_MOVE,
  MAX_AGE_SECONDS,
  checkPoint,
  headingFor,
  headingOf,
  kmhOf,
  phoneHeading,
  type Accepted,
  type Point,
  type Refusal,
} from './rules.js';

/** How long a "future" refusal keeps "Your phone's time is wrong" up with nothing newer (D-103). */
const CLOCK_AHEAD_WINDOW_S = 120;

/** Papers a driver cannot drive without once they end. */
const DATED_PAPERS = ['licence', 'roadworthy', 'insurance'] as const;
/** Location reports per driver per minute (the app sends about one a minute, more on a trip). */
const REPORTS_PER_MINUTE = 40;
/** Where the truck's heading was last worked out (D-076), per driver. */
const headingFromKey = (driverId: string) => `location:heading-from:${driverId}`;

/**
 * Drivers going online and offline, and every position they send (D-051).
 *
 * A position is a claim, not a fact (Spec §6): it must come from the signed-in driver,
 * be precise, recent, inside Ghana, newer than the last one, and believable after the last
 * one (no truck drives 150 km/h). Refused points are counted for the admin live map.
 * While a driver is only online the server keeps the latest position and nothing else;
 * during a trip each accepted point is kept with the trip.
 */
@Injectable()
export class PresenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly places: PlacesProvider,
    private readonly limits: RateLimitService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly fees: FeesLedger,
  ) {}

  /** DOffline "Go online". The phone's position comes with it. */
  async goOnline(driverId: string, point: Point) {
    const now = new Date();
    const d = await this.prisma.driverProfile.findUnique({
      where: { userId: driverId },
      include: {
        vehicle: true,
        presence: true,
        papers: {
          where: {
            paper: { in: [...DATED_PAPERS] },
            endsOn: { lt: new Date(now.toISOString().slice(0, 10)) },
          },
          select: { paper: true },
        },
        user: {
          select: {
            deletedAt: true,
            blocks: {
              where: {
                scope: 'driver',
                liftedAt: null,
                OR: [{ until: null }, { until: { gt: now } }],
              },
              orderBy: { createdAt: 'desc' },
            },
          },
        },
      },
    });
    if (!d || d.user.deletedAt) throw apiError(401, 'SESSION_ENDED');
    if (d.approval !== 'approved') throw apiError(403, 'NOT_APPROVED');
    const [block] = d.user.blocks;
    if (block)
      throw apiError(403, 'BLOCKED', {
        reason: block.reason,
        ...(block.until && { until: block.until.toISOString() }),
      });
    if (d.papers.length)
      throw apiError(409, 'PAPERS_ENDED', { papers: d.papers.map((p) => p.paper) });
    if (!d.vehicle || d.vehicle.retiredAt) throw apiError(409, 'NO_TRUCK');
    // Fees late and not reported paid (D-055): the app opens "Pay your fees to go online".
    const late = await this.prisma.$transaction((tx) => this.fees.late(tx, driverId, now));
    if (late.length)
      throw apiError(402, 'FEES_OVERDUE', {
        amount: toCedis(late.reduce((sum, s) => sum + s.amountP, 0)),
        dueOn: ymd(late[0].dueOn),
      });

    const last = d.presence?.online ? acceptedOf(d.presence) : null;
    const why = checkPoint(point, last, now);
    if (why) throw apiError(422, 'POSITION_NEEDED', { why });
    const at = new Date(point.at);
    if (at.getTime() < now.getTime() - FRESH_SECONDS * 1000)
      throw apiError(422, 'POSITION_NEEDED', { why: 'old' });
    // Without the phone's heading, keep the one the server worked out while online (D-076).
    const heading = phoneHeading(point) ?? (d.presence?.online ? d.presence.heading : null);

    await this.prisma.$executeRaw`
      INSERT INTO driver_presence (driver_id, online, online_since, lat, lng, location,
        accuracy_m, heading, speed_kmh, located_at, received_at, refused_points, updated_at)
      VALUES (${driverId}::uuid, true, now(), ${point.latitude}, ${point.longitude},
        ST_SetSRID(ST_MakePoint(${point.longitude}, ${point.latitude}), 4326)::geography,
        ${Math.round(point.accuracy)}, ${heading}, ${kmhOf(point.speed)},
        ${at}, ${now}, 0, now())
      ON CONFLICT (driver_id) DO UPDATE SET
        online = true,
        online_since = CASE WHEN driver_presence.online THEN driver_presence.online_since ELSE now() END,
        refused_points = CASE WHEN driver_presence.online THEN driver_presence.refused_points ELSE 0 END,
        lat = EXCLUDED.lat, lng = EXCLUDED.lng, location = EXCLUDED.location,
        accuracy_m = EXCLUDED.accuracy_m, heading = EXCLUDED.heading,
        speed_kmh = EXCLUDED.speed_kmh, located_at = EXCLUDED.located_at,
        received_at = ${now}, updated_at = now()`;
    return this.status(driverId);
  }

  /** DOnline "Go offline". Not during a trip; an open offer counts as skipped. */
  async goOffline(driverId: string) {
    if (await this.dispatch.currentTrip(this.prisma, driverId)) throw apiError(409, 'ON_TRIP');
    await this.takeOffline(driverId);
    return this.status(driverId);
  }

  /**
   * Offline now, with any open offer counted as skipped: "Go offline", and staff blocking a
   * driver who is not on a trip (ADriver). The caller checks for a trip under way.
   */
  async takeOffline(driverId: string) {
    await this.dispatch.skipOpenOffer(driverId);
    await this.redis.del(headingFromKey(driverId)).catch(() => undefined);
    // The position is not kept once the driver is offline (one statement: the database
    // checks that the position columns change together).
    await this.prisma.$executeRaw`
      UPDATE driver_presence SET online = false, online_since = NULL, lat = NULL, lng = NULL,
        location = NULL, accuracy_m = NULL, heading = NULL, speed_kmh = NULL, offer_id = NULL,
        updated_at = now()
      WHERE driver_id = ${driverId}::uuid`;
  }

  /**
   * Positions from the phone (about every minute or 200 m while online, every few seconds
   * on a trip). Each is checked; the newest good one becomes the driver's position.
   */
  async report(driverId: string, points: Point[]) {
    // Redis down: positions keep coming (the trip must stay visible); the checks below still apply.
    const hit = await this.limits
      .hit(`location:${driverId}`, REPORTS_PER_MINUTE, 60)
      .catch(() => ({ allowed: true, retryAfterSec: 0 }));
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfter: hit.retryAfterSec });
    const p = await this.prisma.driverPresence.findUnique({ where: { driverId } });
    if (!p?.online) throw apiError(409, 'NOT_ONLINE');
    const trip = await this.dispatch.currentTrip(this.prisma, driverId);

    const now = new Date();
    let last: Accepted | null = acceptedOf(p);
    const good: Point[] = [];
    // The heading for phones that send none (D-076): measured from where it was last worked
    // out (kept in Redis), else from the last accepted point.
    let heading = p.heading;
    let headingFrom: LatLng | null =
      (await this.redis
        .get(headingFromKey(driverId))
        .then(parsePlace)
        .catch(() => null)) ?? last;
    let refused = 0;
    let lastWhy: Refusal | null = null;
    const streakKey = `location:jumps:${driverId}`;
    for (const point of [...points].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
      let why = checkPoint(point, last, now);
      if (why === 'jump') {
        // Several jumps in a row that agree with each other: the old point was wrong.
        // Without Redis the streak is unknown, so a jump stays refused.
        const streak = await this.redis
          .multi()
          .incr(streakKey)
          .expire(streakKey, 600)
          .exec()
          .then((r) => Number(r?.[0]?.[1] ?? 0))
          .catch(() => 0);
        if (streak >= JUMPS_TO_MOVE) {
          await this.redis.del(streakKey).catch(() => undefined);
          why = null;
          lastWhy = 'jump';
        }
      } else if (why === null) {
        await this.redis.del(streakKey).catch(() => undefined);
      }
      if (why) {
        refused++;
        lastWhy = why;
        continue;
      }
      good.push(point);
      last = { latitude: point.latitude, longitude: point.longitude, at: new Date(point.at) };
      const turned = headingFor(point, headingFrom, heading);
      heading = turned.heading;
      headingFrom = turned.from;
    }

    const newest = good[good.length - 1];
    if (newest) {
      await this.prisma.$executeRaw`
        UPDATE driver_presence SET
          lat = ${newest.latitude}, lng = ${newest.longitude},
          location = ST_SetSRID(ST_MakePoint(${newest.longitude}, ${newest.latitude}), 4326)::geography,
          accuracy_m = ${Math.round(newest.accuracy)}, heading = ${heading},
          speed_kmh = ${kmhOf(newest.speed)}, located_at = ${new Date(newest.at)},
          -- The app's clock, as last_refused_at: the two are compared (clockAhead).
          received_at = ${now}, updated_at = now()
        WHERE driver_id = ${driverId}::uuid AND online`;
      if (headingFrom)
        await this.redis
          .set(
            headingFromKey(driverId),
            `${headingFrom.latitude},${headingFrom.longitude}`,
            'EX',
            MAX_AGE_SECONDS,
          )
          .catch(() => undefined);
    }
    if (refused || lastWhy)
      await this.prisma.driverPresence.update({
        where: { driverId },
        data: {
          refusedPoints: { increment: refused },
          lastRefusedAt: now,
          lastRefusedWhy: lastWhy,
        },
      });
    // During a trip every accepted point is kept with it (the customer's map, disputes), as
    // the phone sent it: its own heading, not the one the server worked out.
    if (trip && good.length)
      await this.prisma.driverLocationPoint.createMany({
        data: good.map((g) => ({
          bookingId: trip.id,
          driverId,
          lat: g.latitude,
          lng: g.longitude,
          accuracyM: Math.round(g.accuracy),
          heading: headingOf(g.heading),
          speedKmh: kmhOf(g.speed),
          recordedAt: new Date(g.at),
        })),
      });
    return { accepted: good.length, refused, onTrip: trip !== null };
  }

  /** DOffline / DOnline: online or not, today's money, where, and busy areas nearby. */
  async status(driverId: string) {
    const now = new Date();
    const [p, blocks, today] = await Promise.all([
      this.prisma.driverPresence.findUnique({ where: { driverId } }),
      this.prisma.accountBlock.findMany({
        where: {
          userId: driverId,
          scope: 'driver',
          liftedAt: null,
          OR: [{ until: null }, { until: { gt: now } }],
        },
        orderBy: { createdAt: 'desc' },
        take: 1,
      }),
      this.todayKeepP(driverId, now),
    ]);
    const at = p?.lat != null && p.lng != null ? { latitude: p.lat, longitude: p.lng } : null;
    const place = at ? await this.places.reverse(at) : null;
    const [block] = blocks;
    // Refused as "future" in the last two minutes and nothing accepted since (D-103).
    const clockAhead =
      p?.online &&
      p.lastRefusedWhy === 'future' &&
      p.lastRefusedAt &&
      p.lastRefusedAt.getTime() > now.getTime() - CLOCK_AHEAD_WINDOW_S * 1000 &&
      (!p.receivedAt || p.receivedAt < p.lastRefusedAt);
    return {
      online: Boolean(p?.online),
      todayKeep: Math.round(today / 100),
      area: place ? (place.area ?? place.title) : '',
      ...(at && { position: { coord: at, heading: p?.heading ?? 0 } }),
      busyAreas: at ? await this.busyAreas(at) : [],
      ...(block && {
        blocked: {
          reason: block.reason,
          until: (block.until ?? new Date(now.getTime() + 365 * 86_400_000)).toISOString(),
        },
      }),
      ...(clockAhead && { clockAhead: true as const }),
    };
  }

  /** What the driver kept today: completed trips, with any waiting fee (D-053). Ghana time is UTC. */
  private async todayKeepP(driverId: string, now: Date) {
    const rows = await this.prisma.booking.findMany({
      where: {
        driverId,
        status: 'completed',
        completedAt: { gte: new Date(now.toISOString().slice(0, 10)) },
      },
      select: { subtotalP: true, feeBasisPoints: true, waitingFeeP: true, feeReliefP: true },
    });
    return rows.reduce((sum, b) => sum + netKeepP(b), 0);
  }

  /**
   * DOnline's orange areas: pickups booked in the last hour within 25 km, grouped by
   * area (at least two bookings; "strong" from five).
   */
  private async busyAreas(at: { latitude: number; longitude: number }) {
    const rows = await this.prisma.$queryRaw<
      { area: string; lat: number; lng: number; n: bigint }[]
    >`
      SELECT COALESCE(s.area, s.title) AS area, AVG(s.lat)::float8 AS lat,
        AVG(s.lng)::float8 AS lng, COUNT(*) AS n
      FROM bookings b JOIN booking_stops s ON s.booking_id = b.id AND s.seq = 0
      WHERE b.created_at > now() - interval '1 hour'
        AND ST_DWithin(ST_SetSRID(ST_MakePoint(s.lng, s.lat), 4326)::geography,
          ST_SetSRID(ST_MakePoint(${at.longitude}, ${at.latitude}), 4326)::geography, 25000)
      GROUP BY 1 HAVING COUNT(*) >= 2 ORDER BY n DESC LIMIT 3`;
    return rows.map((r) => ({
      name: r.area,
      coord: { latitude: r.lat, longitude: r.lng },
      ...(Number(r.n) >= 5 && { strong: true }),
    }));
  }
}

/** "5.6037,-0.187" → a place; null for anything else. */
function parsePlace(v: string | null): LatLng | null {
  const [lat, lng] = (v ?? '').split(',').map(Number);
  return v && Number.isFinite(lat) && Number.isFinite(lng)
    ? { latitude: lat, longitude: lng }
    : null;
}

function acceptedOf(p: {
  lat: number | null;
  lng: number | null;
  locatedAt: Date | null;
}): Accepted | null {
  return p.lat != null && p.lng != null && p.locatedAt
    ? { latitude: p.lat, longitude: p.lng, at: p.locatedAt }
    : null;
}
