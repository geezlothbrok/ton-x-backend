import { randomInt, randomUUID } from 'node:crypto';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { driverActor } from '../accounts/views.js';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { blockedBetween, notBlockedSql } from '../complaints/blocked.js';
import { numberOf, tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { EligibilityService, journeyOf } from '../eligibility/eligibility.service.js';
import type { GoodsKindName, WeightName } from '../eligibility/journey.js';
import { Prisma, type Booking, type BookingOffer, type Staff } from '../generated/prisma/client.js';
import {
  newLoad,
  noDriver,
  tripAccepted,
  tripAssigned,
  tripRemoved,
} from '../notifications/notification.rules.js';
import { tripPeople } from '../notifications/trip-people.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { OfferRoads, type OfferAsk } from '../maps/offer-road.js';
import { DONE_SHOWN_MINUTES } from '../trips/loading.js';
import { DispatchQueue } from './dispatch.queue.js';
import {
  ANSWER_GRACE_SECONDS,
  FRESH_SECONDS,
  LATER_CURRENT_MINUTES,
  LATER_GAP_HOURS,
  LATER_SEARCH_MINUTES,
  NEXT_LOAD_KM,
  RETRY_SECONDS,
  SEARCH_SECONDS,
  pickRadius,
  searchOver,
} from './rules.js';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;

/** Booking states where a driver has the load (D-006 ACCEPTED up to DELIVERED). */
export const WITH_DRIVER = [
  'accepted',
  'arrived_pickup',
  'in_transit',
  'arrived_dropoff',
  'delivered',
] as const;
/**
 * Drivers who get no new loads even while online (they stay online to finish a trip):
 * blocked (D-030), or late again after staff did not find their payment (D-090).
 * `id` is the driver's id column.
 */
export const stoppedSql = (id: Prisma.Sql) => Prisma.sql`(
  EXISTS (SELECT 1 FROM account_blocks ab WHERE ab.user_id = ${id}
    AND ab.scope = 'driver' AND ab.lifted_at IS NULL
    AND (ab.until IS NULL OR ab.until > now()))
  OR EXISTS (SELECT 1 FROM driver_fee_statements f WHERE f.driver_id = ${id}
    AND f.not_found_at IS NOT NULL AND f.reported_at IS NULL AND f.received_at IS NULL
    AND f.carried_into_id IS NULL AND f.amount_p > 0
    AND f.due_on < (now() AT TIME ZONE 'UTC')::date))`;

/**
 * D-092: a trip (`x`) its driver is finishing, which leaves room for one next load:
 * offloading, waiting to be paid, or on the way and within NEXT_LOAD_KM of the drop-off by
 * the driver's last accepted position (`p`, their driver_presence row).
 */
const FINISHING = Prisma.sql`(x.status IN ('arrived_dropoff', 'delivered')
  OR (x.status = 'in_transit' AND p.location IS NOT NULL AND ST_DWithin(p.location,
    (SELECT ST_SetSRID(ST_MakePoint(s.lng, s.lat), 4326)::geography FROM booking_stops s
      WHERE s.booking_id = x.id ORDER BY s.seq DESC LIMIT 1),
    ${NEXT_LOAD_KM * 1000})))`;

/** A driver's trips for now (or a later one within the hour), as a booking filter. */
function nowTrips(driverId: string) {
  return {
    driverId,
    status: { in: [...WITH_DRIVER] },
    OR: [{ pickupAt: null }, { pickupAt: { lte: later(LATER_CURRENT_MINUTES) } }],
  } satisfies Prisma.BookingWhereInput;
}

/** D-092: what a next load's customer is told about the trip the driver is finishing. */
export const finishingOf = (status: Booking['status']) =>
  status === 'arrived_dropoff' ? ('offloading' as const) : ('trip' as const);

/** States a search runs in. */
const SEARCHING = ['requested', 'offered'] as const;

/** Booking goods in the database → the names the eligibility rules use. */
export const GOODS_NAME = {
  spare_parts: 'spare-parts',
  furniture: 'furniture',
  food: 'food',
  building: 'building',
  vehicle: 'vehicle',
  container: 'container',
} as const satisfies Record<string, GoodsKindName>;
export const WEIGHT_NAME = {
  under_1t: 'under-1t',
  one_to_5t: '1-5t',
  over_5t: 'over-5t',
} as const satisfies Record<string, WeightName>;

/** A driver who could be offered (or given) a load, nearest first. */
export interface Nearby {
  driverId: string;
  vehicleId: string;
  /** Straight-line metres to the pickup. */
  metres: number;
  /** Where the truck is (the last position the server accepted). */
  lat: number | null;
  lng: number | null;
}

const journeyFor = (b: Booking) =>
  journeyOf(Math.round(b.distanceM / 1000), Math.round(b.durationS / 60), {
    kind: GOODS_NAME[b.goodsKind],
    weight: WEIGHT_NAME[b.weight],
  });

const later = (minutes: number, from = new Date()) => new Date(from.getTime() + minutes * 60_000);

/**
 * Dispatch (Phase 4 step 3, D-051): offers a booking to one driver at a time for 20
 * seconds, nearest first, 10 km around the pickup and then 25 km, until a driver accepts,
 * 5 drivers were asked, or the search time ends (D-049).
 *
 * Safe when several things happen at once: every step locks the booking row, every
 * driver-side change locks the driver's row, and each change is a conditional update
 * (only from the expected state). So two drivers can never both win a load, and a driver
 * can never hold two loads or two open offers.
 */
@Injectable()
export class DispatchService implements OnModuleInit {
  private readonly logger = new Logger('Dispatch');

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: DispatchQueue,
    private readonly eligibility: EligibilityService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService<Env, true>,
    private readonly settings: SettingsService,
    private readonly offerRoads: OfferRoads,
  ) {}

  onModuleInit() {
    this.queue.on('advance', async ({ bookingId }) => {
      if (bookingId) await this.advance(bookingId);
    });
    this.queue.on('sweep', () => this.sweep());
  }

  // ——— Searching ———

  /**
   * Take the next step for a booking now (call after the booking's transaction is saved).
   * A failure here never fails the customer's request: the sweep picks it up.
   */
  async kick(bookingId: string) {
    try {
      await this.advance(bookingId);
    } catch (e) {
      this.logger.warn(`Dispatch step failed for ${bookingId}: ${(e as Error).message}`);
      await this.queue.advanceAt(bookingId, later(5 / 60)).catch(() => undefined);
    }
  }

  /** One step of a search; schedules the next one. */
  async advance(bookingId: string) {
    const made: OfferAsk[] = [];
    const next = await this.prisma.$transaction((tx) => this.step(tx, bookingId, made), {
      timeout: 15_000,
    });
    // D-079: the road to the pickup is asked once the offer is saved (never inside the
    // transaction), so the driver's offer screen has it when it opens.
    for (const ask of made) this.offerRoads.warm(ask);
    if (next) await this.queue.advanceAt(bookingId, next);
  }

  /**
   * Returns when to look again, or null when the search is over. An offer made is noted in
   * `made` (the truck and the pickup), for its road to the pickup.
   */
  private async step(tx: Tx, bookingId: string, made: OfferAsk[]): Promise<Date | null> {
    await this.lockBooking(tx, bookingId);
    const b = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { stops: { where: { seq: 0 } } },
    });
    if (!b || !SEARCHING.includes(b.status as never) || !b.searchEndsAt) return null;
    const now = new Date();

    const pending = await tx.bookingOffer.findFirst({ where: { bookingId, status: 'pending' } });
    if (pending) {
      const ends = pending.expiresAt.getTime() + ANSWER_GRACE_SECONDS * 1000;
      if (ends > now.getTime()) return new Date(ends);
      await this.endOffer(tx, pending, 'expired');
      await tx.booking.update({ where: { id: bookingId }, data: { status: 'requested' } });
    }

    const tried = await tx.bookingOffer.count({ where: { bookingId, round: b.searchStartedAt } });
    if (searchOver(tried, b.searchEndsAt, now, b.pickupAt !== null)) {
      await tx.booking.update({ where: { id: bookingId }, data: { status: 'no_driver_found' } });
      const event = await tx.bookingEvent.create({
        data: { bookingId, kind: 'no_driver_found', actorType: 'system' },
      });
      // The customer may have left the app while it searched (D-058).
      await this.notifications.notify(tx, {
        userId: b.customerId,
        app: 'customer',
        draft: noDriver({ trip: tripNumber(b.number) }),
        dedupeKey: `no_driver:${event.id}`,
      });
      return null;
    }

    const pickup = b.stops[0];
    // Settings "First search distance", "Widest search" and "Seconds to accept a load".
    const s = await this.settings.current();
    const radii = [s.firstSearchKm, s.widestSearchKm];
    const nearby = await this.nearby(tx, b, pickup, { maxKm: s.widestSearchKm, forOffer: true });
    const { list } = pickRadius(
      radii.map((km) => nearby.filter((n) => n.metres <= km * 1000)),
      radii,
    );
    for (const c of list) {
      const offer = await this.offerTo(tx, b, c, now, s.acceptSeconds);
      if (!offer) continue;
      const answerBy = offer.expiresAt.getTime() + ANSWER_GRACE_SECONDS * 1000;
      if (c.lat !== null && c.lng !== null)
        made.push({
          offerId: offer.id,
          from: { latitude: c.lat, longitude: c.lng },
          to: { latitude: pickup.lat, longitude: pickup.lng },
          // The offer's life, and a minute more for the accept to hand the line to the trip.
          keepS: (answerBy - now.getTime()) / 1000 + 60,
        });
      return new Date(answerBy);
    }
    // Nobody free yet: note that we looked, so the catch-up does not look again at once.
    await tx.booking.update({ where: { id: bookingId }, data: { updatedAt: now } });
    return new Date(Math.min(now.getTime() + RETRY_SECONDS * 1000, b.searchEndsAt.getTime()));
  }

  /**
   * Drivers of the booking's truck type around the pickup who are online (position
   * fresh), free, and can take the journey (Spec §18, checked again here), and who did not
   * block the customer or get blocked by them (D-018). Nearest first.
   * `forOffer` also leaves out drivers answering another offer and drivers already asked
   * in this search.
   */
  async nearby(
    db: Db,
    b: Booking,
    at: { lat: number; lng: number },
    o: { maxKm: number; forOffer: boolean; limit?: number },
  ): Promise<Nearby[]> {
    const point = Prisma.sql`ST_SetSRID(ST_MakePoint(${at.lng}, ${at.lat}), 4326)::geography`;
    // A driver with another load in the window this trip needs is not free.
    const busyUntil = new Date(
      (b.pickupAt ?? new Date()).getTime() + b.durationS * 1000 + 90 * 60_000,
    );
    const rows = await db.$queryRaw<Nearby[]>`
      SELECT p.driver_id AS "driverId", d.vehicle_id AS "vehicleId",
        ST_Distance(p.location, ${point})::float8 AS "metres", p.lat, p.lng
      FROM driver_presence p
      JOIN driver_profiles d ON d.user_id = p.driver_id
      JOIN vehicles v ON v.id = d.vehicle_id
      WHERE p.online
        AND p.received_at > now() - make_interval(secs => ${FRESH_SECONDS})
        AND v.truck_type_id = ${b.truckTypeId}::uuid AND v.retired_at IS NULL
        AND ST_DWithin(p.location, ${point}, ${o.maxKm * 1000})
        ${
          o.forOffer
            ? Prisma.sql`AND p.offer_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM booking_offers x WHERE x.booking_id = ${b.id}::uuid
          AND x.round = ${b.searchStartedAt} AND x.driver_id = p.driver_id)`
            : Prisma.empty
        }
        AND NOT EXISTS (SELECT 1 FROM booking_events e WHERE e.booking_id = ${b.id}::uuid
          AND e.kind = 'driver_cancelled' AND e.actor_id = p.driver_id)
        AND ${notBlockedSql(Prisma.sql`p.driver_id`, b.customerId)}
        AND NOT ${stoppedSql(Prisma.sql`p.driver_id`)}
        -- Free: no other load in the window, except one being finished (D-092). A next
        -- load taken is not being finished, so there is one at a time.
        AND NOT EXISTS (SELECT 1 FROM bookings x WHERE x.driver_id = p.driver_id
          AND x.id <> ${b.id}::uuid
          AND x.status IN ('accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff', 'delivered')
          AND (x.pickup_at IS NULL OR x.pickup_at < ${busyUntil})
          AND NOT ${FINISHING})
      ORDER BY "metres"
      LIMIT ${o.limit ?? 30}`;
    if (rows.length === 0) return [];
    const verdicts = await this.eligibility.explain(
      b.truckTypeId,
      journeyFor(b),
      db,
      rows.map((r) => r.vehicleId),
    );
    const ok = new Set(verdicts.filter((v) => v.reason === null).map((v) => v.vehicleId));
    return rows.filter((r) => ok.has(r.vehicleId));
  }

  /** Ask one driver; null if they just became busy (another offer got there first). */
  private async offerTo(
    tx: Tx,
    b: Booking,
    c: Nearby,
    now: Date,
    offerSeconds: number,
  ): Promise<BookingOffer | null> {
    const id = randomUUID();
    const { count } = await tx.driverPresence.updateMany({
      where: { driverId: c.driverId, online: true, offerId: null },
      data: { offerId: id },
    });
    if (count === 0) return null;
    // D-018: a block saved after the search query ran. Checked once this driver's presence
    // row is held, so a block saved after this check finds the offer: withdrawBlocked waits
    // for this row before it looks.
    if (await blockedBetween(tx, b.customerId, c.driverId)) {
      await tx.driverPresence.updateMany({
        where: { driverId: c.driverId, offerId: id },
        data: { offerId: null },
      });
      return null;
    }
    const offer = await tx.bookingOffer.create({
      data: {
        id,
        bookingId: b.id,
        driverId: c.driverId,
        vehicleId: c.vehicleId,
        round: b.searchStartedAt,
        distanceM: Math.round(c.metres * 1.18),
        sentAt: now,
        expiresAt: new Date(now.getTime() + offerSeconds * 1000),
      },
    });
    await tx.booking.update({ where: { id: b.id }, data: { status: 'offered' } });
    await tx.bookingEvent.create({
      data: {
        bookingId: b.id,
        kind: 'offered',
        actorType: 'system',
        data: { driverId: c.driverId },
      },
    });
    // Rings the driver's phone when the app is in the background (D-057); never sent late.
    const stops = await tx.bookingStop.findMany({
      where: { bookingId: b.id, kind: { in: ['pickup', 'dropoff'] } },
      select: { kind: true, area: true, title: true },
    });
    const place = (k: 'pickup' | 'dropoff') => {
      const s = stops.find((x) => x.kind === k);
      return s?.area ?? s?.title ?? (k === 'pickup' ? 'Pickup' : 'drop-off');
    };
    await this.notifications.notify(tx, {
      userId: c.driverId,
      app: 'driver',
      draft: newLoad({ pickup: place('pickup'), dropoff: place('dropoff') }),
      dedupeKey: `offer:${offer.id}`,
      expiresAt: offer.expiresAt,
    });
    return offer;
  }

  /** Close an open offer and free the driver for the next one. */
  private async endOffer(
    tx: Tx,
    offer: BookingOffer,
    status: 'expired' | 'declined' | 'withdrawn' | 'accepted',
  ) {
    const { count } = await tx.bookingOffer.updateMany({
      where: { id: offer.id, status: 'pending' },
      data: { status, answeredAt: new Date() },
    });
    await tx.driverPresence.updateMany({ where: { offerId: offer.id }, data: { offerId: null } });
    if (count && (status === 'expired' || status === 'declined'))
      await tx.bookingEvent.create({
        data: {
          bookingId: offer.bookingId,
          kind: status === 'expired' ? 'offer_expired' : 'offer_declined',
          actorType: status === 'expired' ? 'system' : 'driver',
          actorId: status === 'expired' ? null : offer.driverId,
          data: { driverId: offer.driverId },
        },
      });
  }

  /**
   * A customer and a driver just blocked each other (D-018): withdraw any offer one of them
   * holds for the other's load, and ask the next driver at once. The other person is not
   * told why (the driver sees the offer end, as when a booking is cancelled). Call after
   * the block is saved; safe to call twice.
   *
   * A trip already accepted between them is left alone: it keeps going and finishes (as a
   * running trip does when staff block a driver, D-030); chat between them is closed.
   */
  async withdrawBlocked(a: string, b: string) {
    // Wait for any offer being made to either of them right now to be saved (offerTo holds
    // the driver's presence row until then and checks blocks again after taking it).
    // Each row on its own, so this never holds one while waiting for the other.
    for (const driverId of [a, b])
      await this.prisma.$queryRaw`
        SELECT 1 FROM driver_presence WHERE driver_id = ${driverId}::uuid FOR UPDATE`;
    const open = await this.prisma.bookingOffer.findMany({
      where: {
        status: 'pending',
        OR: [
          { driverId: a, booking: { customerId: b } },
          { driverId: b, booking: { customerId: a } },
        ],
      },
      select: { id: true, bookingId: true, driverId: true },
    });
    for (const o of open) {
      const ended = await this.prisma.$transaction(
        async (tx) => {
          // The same order as accepting: the booking, then the driver.
          await this.lockBooking(tx, o.bookingId);
          await this.lockDriver(tx, o.driverId);
          const offer = await tx.bookingOffer.findUniqueOrThrow({ where: { id: o.id } });
          if (offer.status !== 'pending') return false;
          await this.endOffer(tx, offer, 'withdrawn');
          await tx.booking.updateMany({
            where: { id: offer.bookingId, status: 'offered' },
            data: { status: 'requested' },
          });
          // A "new load" push not sent yet is not sent at all (one already on the phone
          // stays until the app hears the offer ended).
          await tx.notification.updateMany({
            where: { userId: offer.driverId, app: 'driver', dedupeKey: `offer:${offer.id}` },
            data: { expiresAt: new Date() },
          });
          return true;
        },
        { timeout: 15_000 },
      );
      if (ended) await this.kick(o.bookingId);
    }
    return open.length;
  }

  /** The booking was cancelled or given to someone: close any open offer. */
  async release(tx: Tx, bookingId: string) {
    const open = await tx.bookingOffer.findMany({ where: { bookingId, status: 'pending' } });
    for (const o of open) await this.endOffer(tx, o, 'withdrawn');
  }

  /** Start a new search round (after "Try again" or a driver cancelling). */
  newRound(pickupAt: Date | null, now = new Date()) {
    const minimum = new Date(now.getTime() + SEARCH_SECONDS * 1000);
    return {
      searchStartedAt: now,
      searchEndsAt: pickupAt && pickupAt > minimum ? pickupAt : minimum,
    };
  }

  // ——— Drivers answering ———

  async currentOffer(driverId: string) {
    const p = await this.prisma.driverPresence.findUnique({ where: { driverId } });
    if (!p?.offerId) return null;
    const offer = await this.prisma.bookingOffer.findUnique({ where: { id: p.offerId } });
    if (offer?.status !== 'pending' || offer.expiresAt <= new Date()) return null;
    return offer;
  }

  /** DRequest "Accept". Returns the booking id; only one driver can ever win a load. */
  async accept(driverId: string, offerId: string, client: ClientInfo) {
    const result = await this.prisma.$transaction(
      async (tx) => {
        const first = await tx.bookingOffer.findUnique({ where: { id: offerId } });
        if (!first || first.driverId !== driverId) throw apiError(404, 'NOT_FOUND');
        await this.lockBooking(tx, first.bookingId);
        await this.lockDriver(tx, driverId);
        const offer = await tx.bookingOffer.findUniqueOrThrow({ where: { id: offerId } });
        const b = await tx.booking.findUniqueOrThrow({ where: { id: offer.bookingId } });
        const now = Date.now();
        const late = now > offer.expiresAt.getTime() + ANSWER_GRACE_SECONDS * 1000;
        if (offer.status !== 'pending' || late || b.status !== 'offered')
          throw apiError(409, 'OFFER_ENDED');
        // D-018: blocked since the offer was made (withdrawBlocked normally ends it first).
        // Said as an ended offer: the driver is not told they were blocked.
        if (await blockedBetween(tx, b.customerId, driverId)) {
          await this.endOffer(tx, offer, 'withdrawn');
          await tx.booking.update({ where: { id: b.id }, data: { status: 'requested' } });
          return { refused: 'blocked', bookingId: b.id };
        }
        // Spec §18: checked again at accept (papers may have ended).
        const why = await this.whyNotVehicle(tx, b, offer.vehicleId);
        if (why || (await this.busyElsewhere(tx, driverId, b))) {
          await this.endOffer(tx, offer, 'declined');
          await tx.booking.update({ where: { id: b.id }, data: { status: 'requested' } });
          return { refused: why ?? 'busy', bookingId: b.id };
        }
        await this.endOffer(tx, offer, 'accepted');
        await this.giveTo(tx, b, driverId, offer.vehicleId, null);
        await tx.bookingEvent.create({
          data: { bookingId: b.id, kind: 'accepted', actorType: 'driver', actorId: driverId },
        });
        const name = await this.driverName(tx, driverId);
        await this.audit.write(
          {
            actor: driverActor(driverId, name),
            action: 'booking.accepted',
            category: 'booking',
            resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
            outcome: 'success',
            source: 'driver_app',
            client,
            related: { bookingId: b.id, customerId: b.customerId, driverId },
          },
          tx,
        );
        return { refused: null, bookingId: b.id };
      },
      { timeout: 15_000 },
    );
    if (!result.refused) await this.offerRoads.handOver(offerId, result.bookingId, driverId);
    if (result.refused) {
      await this.kick(result.bookingId);
      const code =
        result.refused === 'busy'
          ? 'DRIVER_BUSY'
          : result.refused === 'blocked'
            ? 'OFFER_ENDED'
            : 'NOT_ELIGIBLE';
      throw apiError(409, code);
    }
    return result.bookingId;
  }

  /** DRequest "Skip": the next driver is asked straight away. Safe to send twice. */
  async skip(driverId: string, offerId: string) {
    const bookingId = await this.prisma.$transaction(async (tx) => {
      const first = await tx.bookingOffer.findUnique({ where: { id: offerId } });
      if (!first || first.driverId !== driverId) throw apiError(404, 'NOT_FOUND');
      await this.lockBooking(tx, first.bookingId);
      const offer = await tx.bookingOffer.findUniqueOrThrow({ where: { id: offerId } });
      if (offer.status !== 'pending') return null;
      await this.endOffer(tx, offer, 'declined');
      await tx.booking.updateMany({
        where: { id: offer.bookingId, status: 'offered' },
        data: { status: 'requested' },
      });
      return offer.bookingId;
    });
    if (bookingId) await this.kick(bookingId);
  }

  /** Going offline answers any open offer with "skip". */
  async skipOpenOffer(driverId: string) {
    const p = await this.prisma.driverPresence.findUnique({ where: { driverId } });
    if (p?.offerId) await this.skip(driverId, p.offerId);
  }

  // ——— Staff ———

  /** ADispatch "Closest free drivers": online, free and able, nearest first (up to 50 km). */
  async candidates(id: string) {
    const b = await this.prisma.booking.findUnique({
      where: { number: numberOf(id) },
      include: { stops: { where: { seq: 0 } } },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    const list = await this.nearby(this.prisma, b, b.stops[0], {
      maxKm: 50,
      forOffer: false,
      limit: 10,
    });
    return { booking: b, list };
  }

  /**
   * ADispatch "Give to this driver", also to change the driver before pickup. The driver
   * must drive this truck type, be able to take the journey (Spec §18) and be free; for
   * a load for now they must also be online.
   */
  async assign(staff: Staff, id: string, driverId: string, client: ClientInfo) {
    const bookingId = await this.prisma.$transaction(
      async (tx) => {
        const found = await tx.booking.findUnique({ where: { number: numberOf(id) } });
        if (!found) throw apiError(404, 'NOT_FOUND');
        await this.lockBooking(tx, found.id);
        await this.lockDriver(tx, driverId);
        const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id } });
        const open = ['requested', 'offered', 'no_driver_found'].includes(b.status);
        if (!open && b.status !== 'accepted') throw apiError(409, 'TRIP_FINISHED');
        if (b.driverId === driverId) throw apiError(409, 'SAME_DRIVER');

        const d = await tx.driverProfile.findUnique({
          where: { userId: driverId },
          include: { vehicle: true, presence: true },
        });
        if (!d) throw apiError(404, 'NOT_FOUND');
        // D-018: the customer and the driver blocked each other.
        if (await blockedBetween(tx, b.customerId, driverId)) throw apiError(409, 'BLOCKED');
        if (!d.vehicle || d.vehicle.retiredAt || d.vehicle.truckTypeId !== b.truckTypeId)
          throw apiError(409, 'WRONG_TRUCK');
        const why = await this.whyNotVehicle(tx, b, d.vehicle.id);
        if (why) throw apiError(409, 'NOT_ELIGIBLE', { reason: why });
        const fresh =
          d.presence?.online &&
          d.presence.receivedAt &&
          d.presence.receivedAt > new Date(Date.now() - FRESH_SECONDS * 1000);
        if (!b.pickupAt && !fresh) throw apiError(409, 'DRIVER_OFFLINE');
        // Answering an offer for another load counts as taken; this load's own offer does not.
        const otherOffer = d.presence?.offerId
          ? await tx.bookingOffer.findFirst({
              where: { id: d.presence.offerId, bookingId: { not: b.id } },
            })
          : null;
        if (otherOffer || (await this.busyElsewhere(tx, driverId, b)))
          throw apiError(409, 'DRIVER_TAKEN');

        await this.release(tx, b.id);
        const before = b.driverId;
        await this.giveTo(tx, b, driverId, d.vehicle.id, staff.id);
        const event = await tx.bookingEvent.create({
          data: {
            bookingId: b.id,
            kind: before ? 'driver_changed' : 'assigned',
            actorType: 'admin',
            actorId: staff.id,
            data: { driverId, ...(before && { from: before }) },
          },
        });
        // Both drivers are told: the new one may not have the app open (D-058).
        const p = await tripPeople(tx, b.id);
        await this.notifications.notify(tx, {
          userId: driverId,
          app: 'driver',
          draft: tripAssigned(p),
          dedupeKey: `assigned:${event.id}`,
        });
        if (before && before !== driverId)
          await this.notifications.notify(tx, {
            userId: before,
            app: 'driver',
            draft: tripRemoved(p),
            dedupeKey: `removed:${event.id}`,
          });
        const names = await tx.driverProfile.findMany({
          where: { userId: { in: [driverId, ...(before ? [before] : [])] } },
          select: { userId: true, fullName: true },
        });
        const nameOf = (uid: string | null) =>
          names.find((n) => n.userId === uid)?.fullName ?? 'Driver';
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: before ? 'booking.driver_changed' : 'booking.assigned',
            category: 'booking',
            resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
            outcome: 'success',
            source: 'admin_dashboard',
            changes: [
              {
                field: 'driver',
                label: 'Driver',
                before: before ? nameOf(before) : null,
                after: nameOf(driverId),
              },
            ],
            client,
            related: { bookingId: b.id, customerId: b.customerId, driverId },
          },
          tx,
        );
        return b.id;
      },
      { timeout: 15_000 },
    );
    return bookingId;
  }

  // ——— Shared ———

  /**
   * The load now belongs to this driver (D-006 ACCEPTED). A new PIN is made for the
   * pickup unless the load already had one (a changed driver keeps the customer's PIN).
   */
  async giveTo(tx: Tx, b: Booking, driverId: string, vehicleId: string, staffId: string | null) {
    const pin = String(randomInt(0, 10_000)).padStart(4, '0');
    await tx.booking.update({
      where: { id: b.id },
      data: {
        status: 'accepted',
        driverId,
        vehicleId,
        acceptedAt: new Date(),
        assignedById: staffId,
        pinEnc: b.pinEnc ?? this.crypto.encrypt(Buffer.from(pin)),
      },
    });
    // Tell the customer (D-056); a changed driver tells them again. A next load (D-092)
    // says the driver comes after the trip they are finishing.
    const first = await this.currentTrip(tx, driverId);
    const [driver, vehicle] = await Promise.all([
      tx.driverProfile.findUnique({ where: { userId: driverId }, select: { fullName: true } }),
      tx.vehicle.findUnique({
        where: { id: vehicleId },
        select: { truckType: { select: { name: true } } },
      }),
    ]);
    await this.notifications.notify(tx, {
      userId: b.customerId,
      app: 'customer',
      draft: tripAccepted({
        trip: tripNumber(b.number),
        driver: driver?.fullName ?? 'Your driver',
        truck: vehicle?.truckType.name ?? 'your truck',
        pickupAt: b.pickupAt,
        ...(first && first.id !== b.id && { finishing: finishingOf(first.status) }),
      }),
      dedupeKey: `trip_accepted:${b.id}:${driverId}`,
    });
  }

  /** The pickup PIN, for the customer (never sent to the driver). */
  pinOf(b: Booking) {
    return b.pinEnc ? this.crypto.decrypt(b.pinEnc).toString() : '';
  }

  /** Why this truck cannot take the booking's journey now (null = it can). */
  async whyNotVehicle(db: Db, b: Booking, vehicleId: string) {
    const all = await this.eligibility.explain(b.truckTypeId, journeyFor(b), db, [vehicleId]);
    const v = all.find((x) => x.vehicleId === vehicleId);
    return v ? v.reason : 'driver_inactive';
  }

  /** whyNotVehicle for many bookings of one truck type, loading the truck once (D-061). */
  whyNotVehicleFor(db: Db, typeId: string, bookings: Booking[], vehicleId: string) {
    return this.eligibility.vehicleAgainst(typeId, vehicleId, bookings.map(journeyFor), db);
  }

  /**
   * The driver has another load in the time this one needs, other than one trip they are
   * finishing (D-092, not when stopped from new loads).
   */
  async busyElsewhere(db: Db, driverId: string, b: Booking) {
    const start = (b.pickupAt ?? new Date()).getTime();
    const gap = LATER_GAP_HOURS * 3_600_000;
    const from = new Date(start - gap);
    const to = new Date(start + Math.max(gap, b.durationS * 1000 + 90 * 60_000));
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT x.id FROM bookings x
      LEFT JOIN driver_presence p ON p.driver_id = x.driver_id
      WHERE x.driver_id = ${driverId}::uuid AND x.id <> ${b.id}::uuid
        AND x.status IN ('accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff', 'delivered')
        AND (x.pickup_at IS NULL OR (x.pickup_at > ${from} AND x.pickup_at < ${to}))
        AND (NOT ${FINISHING} OR ${stoppedSql(Prisma.sql`x.driver_id`)})
      LIMIT 1`;
    return rows.length > 0;
  }

  /** The trip a driver is on now: a load for now, or a later one within the hour. */
  currentTrip(db: Db, driverId: string) {
    return db.booking.findFirst({
      where: nowTrips(driverId),
      orderBy: { acceptedAt: 'asc' },
    });
  }

  /**
   * D-092: the next load a driver took while finishing their current trip (the one after
   * it), or null. It becomes the current trip once that trip is completed.
   */
  async nextLoad(db: Db, driverId: string) {
    const [, next] = await db.booking.findMany({
      where: nowTrips(driverId),
      orderBy: { acceptedAt: 'asc' },
      take: 2,
    });
    return next ?? null;
  }

  /**
   * The trip on the driver's phone: the one under way, or one whose cash was confirmed
   * and that the driver has not closed yet (rated or "Not now"), for up to an hour (D-053).
   * A trip completed after the next load was taken (D-092) shows first, until closed.
   */
  async driverTripRow(db: Db, driverId: string) {
    const current = await this.currentTrip(db, driverId);
    const done = await db.booking.findFirst({
      where: {
        driverId,
        status: 'completed',
        driverClosedAt: null,
        completedAt: {
          gt: new Date(Date.now() - DONE_SHOWN_MINUTES * 60_000),
          ...(current?.acceptedAt && { gte: current.acceptedAt }),
        },
      },
      orderBy: { completedAt: 'desc' },
    });
    return done ?? current;
  }

  private async driverName(db: Db, driverId: string) {
    const d = await db.driverProfile.findUnique({
      where: { userId: driverId },
      select: { fullName: true },
    });
    return d?.fullName ?? null;
  }

  lockBooking(tx: Tx, id: string) {
    return tx.$queryRaw`SELECT 1 FROM bookings WHERE id = ${id}::uuid FOR UPDATE`;
  }

  /** One change at a time per driver (offers, accepts, assigning, taking loads ahead). */
  lockDriver(tx: Tx, driverId: string) {
    return tx.$queryRaw`SELECT 1 FROM driver_profiles WHERE user_id = ${driverId}::uuid FOR UPDATE`;
  }

  /**
   * Catches up on anything a lost timer would have done: later loads due for a search,
   * searches past their time, offers past their 20 seconds. Runs every 30 seconds (and
   * before a customer's bookings are read, so their screen is never behind).
   */
  async catchUp(customerId?: string) {
    const who = customerId ? Prisma.sql`AND customer_id = ${customerId}::uuid` : Prisma.empty;
    const due = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE bookings
      SET search_started_at = now(),
          search_ends_at = GREATEST(pickup_at, now() + make_interval(secs => 60)),
          updated_at = now()
      WHERE status = 'requested' AND search_ends_at IS NULL AND pickup_at IS NOT NULL
        AND pickup_at <= now() + make_interval(mins => ${LATER_SEARCH_MINUTES}) ${who}
      RETURNING id`;
    if (due.length)
      await this.prisma.bookingEvent.createMany({
        data: due.map((b) => ({
          bookingId: b.id,
          kind: 'search_started' as const,
          actorType: 'system' as const,
        })),
      });
    const stuck = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT b.id FROM bookings b
      WHERE b.status IN ('requested', 'offered') AND b.search_ends_at IS NOT NULL ${who}
        AND (b.search_ends_at <= now()
          OR EXISTS (SELECT 1 FROM booking_offers o WHERE o.booking_id = b.id
            AND o.status = 'pending'
            AND o.expires_at < now() - make_interval(secs => ${ANSWER_GRACE_SECONDS}))
          OR (b.status = 'requested'
            AND b.updated_at < now() - make_interval(secs => ${RETRY_SECONDS + 5})))
      LIMIT 100`;
    for (const b of [...due, ...stuck]) await this.kick(b.id);
  }

  private readonly lastReadCatchUp = new Map<string, number>();

  /**
   * catchUp before a read (trips, a booking, the staff lists), at most once per
   * READ_CATCH_UP_MS for each customer (or for staff) in this copy, so a screen polling
   * every few seconds does not run the catch-up queries each time (D-061).
   */
  async catchUpForRead(customerId?: string) {
    const gap = this.config.get('READ_CATCH_UP_MS', { infer: true });
    const key = customerId ?? '*';
    const now = Date.now();
    if (gap > 0 && (this.lastReadCatchUp.get(key) ?? 0) > now - gap) return;
    if (this.lastReadCatchUp.size > 10_000) this.lastReadCatchUp.clear();
    this.lastReadCatchUp.set(key, now);
    await this.catchUp(customerId);
  }

  /**
   * Every 30 seconds: catch up, and take drivers offline whose phone stopped sending or
   * who were blocked during a trip that has now ended.
   */
  async sweep() {
    await this.catchUp();
    await this.prisma.$executeRaw`
      UPDATE driver_presence p
      SET online = false, online_since = NULL, lat = NULL, lng = NULL, location = NULL,
          accuracy_m = NULL, heading = NULL, speed_kmh = NULL, updated_at = now()
      WHERE p.online AND p.offer_id IS NULL
        AND (p.received_at IS NULL OR p.received_at < now() - make_interval(mins => 30)
          -- Blocked (D-030), or late again after staff did not find the payment (D-090),
          -- while on a trip: offline once that trip is over.
          OR ${stoppedSql(Prisma.sql`p.driver_id`)})
        AND NOT EXISTS (SELECT 1 FROM bookings x WHERE x.driver_id = p.driver_id
          AND x.status IN ('accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff', 'delivered')
          AND (x.pickup_at IS NULL OR x.pickup_at < now() + make_interval(mins => ${LATER_CURRENT_MINUTES})))`;
  }
}
