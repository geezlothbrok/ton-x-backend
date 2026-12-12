import { timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { driverActor } from '../accounts/views.js';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { numberOf, tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { DispatchService } from '../dispatch/dispatch.service.js';
import { checkPoint, FRESH_SECONDS, inGhana, MAX_ACCURACY_M } from '../dispatch/rules.js';
import type {
  Booking,
  BookingEventKind,
  EvidenceKind,
  Prisma,
  Staff,
} from '../generated/prisma/client.js';
import { straightKm, type LatLng } from '../maps/geo.js';
import { ARRIVED_METRES, heldHistory, loadingClock, PIN_TRIES, reviewStateOf } from './loading.js';
import type {
  ArriveBody,
  DeliverBody,
  DriverRatingBody,
  EvidenceInfo,
  LoadIssueBody,
  NoPayBody,
  StartBody,
  StepMeta,
} from './trip.schemas.js';
import {
  driverArrived,
  FRESH_FOR_S,
  tripDelivered,
  tripStarted,
} from '../notifications/notification.rules.js';
import { freshUntil, tripPeople } from '../notifications/trip-people.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { LateFeesService } from '../money/late-fees.service.js';
import { EmailOutbox } from '../email/email-outbox.js';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;

const LOADING_KINDS: EvidenceKind[] = ['loading_on_truck', 'loading_tied_down'];

/** A step that was already done: the caller answers with the trip as it is now. */
const REPEAT = Symbol('repeat');

/**
 * The driver's trip steps (Phase 4 step 4, D-006, D-025, D-053): arriving, the pickup
 * PIN with the loading photos, proof of delivery, the cash, the rating, and reports to
 * support.
 *
 * Every step carries the phone's id for it (`opId`), so a step sent twice (the answer
 * was lost, or it was saved without internet and sent again) is applied once. A step
 * sent later from the phone's outbox (`queued`) keeps the time it happened, and is not
 * refused for things the driver could not check without internet (distance, PIN): it is
 * accepted and flagged for support instead, because the goods are already moving.
 */
@Injectable()
export class TripStepsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly lateFees: LateFeesService,
    private readonly emails: EmailOutbox,
  ) {}

  /** The trip a step is for: the one under way, or a finished one the driver has open. */
  tripFor(db: Db, driverId: string) {
    return this.dispatch.driverTripRow(db, driverId);
  }

  // ——— Steps ———

  /** DToPickup / DToDrop "I have arrived": within 150 m of the pin, or flagged. */
  async arrive(driverId: string, body: ArriveBody) {
    return this.step(driverId, body, async (tx, b, at) => {
      const toPickup = b.status === 'accepted';
      if (!toPickup && b.status !== 'in_transit') throw apiError(409, 'WRONG_STATE');
      const stop = await tx.bookingStop.findFirstOrThrow({
        where: { bookingId: b.id },
        orderBy: { seq: toPickup ? 'asc' : 'desc' },
      });
      const target = { latitude: stop.lat, longitude: stop.lng };
      const metres = await this.metresAway(tx, b, driverId, target, body, at);
      const far = metres === null || metres > ARRIVED_METRES;
      if (far && !body.force && !body.queued) {
        if (metres === null) throw apiError(422, 'POSITION_NEEDED');
        throw apiError(409, 'NOT_THERE', { metresAway: Math.round(metres / 50) * 50 });
      }
      const away = metres === null ? 'unknown' : `${Math.round(metres)} m`;
      const flag = body.force
        ? `The driver said the pin is in the wrong place (${away} away)`
        : far
          ? `Arrived without internet, ${away} from the pin`
          : null;
      await tx.booking.update({
        where: { id: b.id },
        data: toPickup
          ? { status: 'arrived_pickup', arrivedPickupAt: at }
          : { status: 'arrived_dropoff', arrivedDropoffAt: at },
      });
      await this.event(tx, b, toPickup ? 'arrived_pickup' : 'arrived_dropoff', driverId, body, at, {
        flag,
        data: { metres: metres === null ? null : Math.round(metres) },
      });
      // The customer may have put the phone away (D-058).
      const p = await tripPeople(tx, b.id);
      await this.notifications.notify(tx, {
        userId: b.customerId,
        app: 'customer',
        draft: driverArrived({ ...p, at: toPickup ? 'pickup' : 'dropoff' }),
        dedupeKey: `arrived:${b.id}:${toPickup ? 'pickup' : 'dropoff'}`,
        // From when it happened: a step sent late without internet is old news.
        expiresAt: freshUntil(FRESH_FOR_S.step, at),
      });
    });
  }

  /**
   * DLoading "Start trip": the PIN the customer reads out, and two or more loading
   * photos. Three wrong PINs lock it until support unlocks it (they call the customer).
   */
  async start(driverId: string, body: StartBody) {
    const result = await this.step(driverId, body, async (tx, b, at) => {
      if (b.status !== 'arrived_pickup') throw apiError(409, 'WRONG_STATE');
      if (body.photos.length < 2 || body.photos.some((p) => !LOADING_KINDS.includes(p.kind)))
        throw apiError(422, 'PHOTOS_MISSING');
      const right = this.pinMatches(b, body.pin);
      let flag: string | null = null;
      if (body.queued) {
        // Typed without internet: the goods are already on the road. Support calls the
        // customer to check (D-025).
        if (b.pinLockedAt) flag = 'Started without internet while the PIN was locked';
        else if (!right) flag = 'Started without internet with a wrong PIN';
      } else {
        if (b.pinLockedAt) throw apiError(423, 'PIN_LOCKED');
        if (!right) return this.wrongPin(tx, b, driverId);
      }
      await this.keepEvidence(tx, b, driverId, body.photos);
      const rules = await tx.pricingRules.findUniqueOrThrow({ where: { id: 1 } });
      const seen = await this.seenAt(tx, b.id, 'arrived_pickup');
      const loadedAt = b.arrivedPickupAt && at < b.arrivedPickupAt ? b.arrivedPickupAt : at;
      const clock = loadingClock({ ...b, loadedAt }, seen, rules);
      const waitingP = clock?.waitingP ?? 0;
      // Late cancel fees from the customer's earlier trips go on this trip's cash (D-096).
      const lateP = await this.lateFees.takeForTrip(tx, b);
      await tx.booking.update({
        where: { id: b.id },
        data: {
          status: 'in_transit',
          loadedAt,
          waitingFeeP: waitingP,
          lateFeeP: lateP,
          totalP: b.subtotalP + waitingP + lateP - b.discountP,
        },
      });
      await this.event(tx, b, 'loaded', driverId, body, loadedAt, {
        flag,
        data: { photos: body.photos.length, waitingMin: clock?.paidMin ?? 0 },
      });
      const p = await tripPeople(tx, b.id);
      await this.notifications.notify(tx, {
        userId: b.customerId,
        app: 'customer',
        draft: tripStarted({ ...p, from: p.pickup, to: p.dropoff }),
        dedupeKey: `started:${b.id}`,
        expiresAt: freshUntil(FRESH_FOR_S.step, loadedAt),
      });
    });
    if (result && typeof result === 'object' && 'triesLeft' in result) {
      if (result.triesLeft === 0) throw apiError(423, 'PIN_LOCKED');
      throw apiError(422, 'PIN_WRONG', { triesLeft: result.triesLeft });
    }
  }

  /** DProof: who took the goods, the delivery photo and their signature. */
  async deliver(driverId: string, body: DeliverBody) {
    return this.step(driverId, body, async (tx, b, at) => {
      if (b.status !== 'arrived_dropoff') throw apiError(409, 'WRONG_STATE');
      if (body.photo.kind !== 'delivery') throw apiError(422, 'PHOTOS_MISSING');
      await this.keepEvidence(tx, b, driverId, [body.photo]);
      await tx.booking.update({
        where: { id: b.id },
        data: {
          status: 'delivered',
          deliveredAt: at,
          receivedBy: body.receivedBy,
          signature: body.signature,
        },
      });
      // Where the phone said it was, kept for the proof of delivery (D-077). The phone's
      // word only: the proof prefers the truck's saved track near this time.
      const pos = body.position && inGhana(body.position) ? body.position : null;
      await this.event(tx, b, 'delivered', driverId, body, at, {
        data: {
          receivedBy: body.receivedBy,
          ...(pos && {
            position: { lat: pos.latitude, lng: pos.longitude, accuracy: pos.accuracy },
          }),
        },
      });
      const dropoff = await tx.bookingStop.findFirst({
        where: { bookingId: b.id, kind: 'dropoff' },
        select: { area: true, title: true },
      });
      await this.notifications.notify(tx, {
        userId: b.customerId,
        app: 'customer',
        draft: tripDelivered({
          trip: tripNumber(b.number),
          place: dropoff?.area ?? dropoff?.title ?? 'the drop-off',
        }),
        dedupeKey: `trip_delivered:${b.id}`,
      });
    });
  }

  /** DCollect "I have the cash": the trip is completed (D-006). */
  async cash(driverId: string, meta: StepMeta, client: ClientInfo) {
    return this.step(driverId, meta, async (tx, b, at) => {
      if (b.status !== 'delivered') throw apiError(409, 'WRONG_STATE');
      await tx.booking.update({
        where: { id: b.id },
        data: { status: 'completed', completedAt: at },
      });
      await this.event(tx, b, 'completed', driverId, meta, at, {
        data: { cashP: b.totalP, customerSaidPaid: b.customerPaidAt !== null },
      });
      // The receipt by email, if the customer asked for them (D-100).
      await this.emails.receipt(tx, b);
      const driver = await tx.driverProfile.findUnique({
        where: { userId: driverId },
        select: { fullName: true },
      });
      await this.audit.write(
        {
          actor: driverActor(driverId, driver?.fullName),
          action: 'booking.completed',
          category: 'booking',
          resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
          outcome: 'success',
          source: 'driver_app',
          client,
          related: { bookingId: b.id, customerId: b.customerId, driverId },
        },
        tx,
      );
    });
  }

  /** DRate: the driver rates the customer; the trip leaves the driver's phone. */
  async rate(driverId: string, body: DriverRatingBody) {
    const stars = starsOf(body.stars);
    return this.closing(driverId, async (tx, b) => {
      const had = await tx.rating.findUnique({
        where: { bookingId_direction: { bookingId: b.id, direction: 'driver_to_customer' } },
      });
      if (had) throw apiError(409, 'ALREADY_RATED');
      const review = reviewStateOf(body.comment);
      await tx.rating.create({
        data: {
          bookingId: b.id,
          direction: 'driver_to_customer',
          reviewerId: driverId,
          revieweeId: b.customerId,
          stars,
          tags: body.tags,
          comment: body.comment.trim(),
          review,
          decisions: heldHistory(review),
        },
      });
    });
  }

  /** DRate "Not now": the trip leaves the driver's phone without a rating. */
  async finish(driverId: string) {
    return this.closing(driverId, () => Promise.resolve());
  }

  /** DNoPay: support calls both sides. The trip stays open until it is sorted out. */
  async noPay(driverId: string, body: NoPayBody) {
    await this.report(driverId, ['delivered'], 'no_pay_reported', body.reason);
  }

  /** DLoadIssue: the load is not as booked; support calls both sides. */
  async loadIssue(driverId: string, body: LoadIssueBody) {
    await this.report(driverId, ['accepted', 'arrived_pickup'], 'load_issue_reported', body.reason);
  }

  // ——— Staff ———

  /** ABooking "Unlock the PIN", after support spoke to the customer. */
  async unlockPin(staff: Staff, id: string, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const found = await tx.booking.findUnique({ where: { number: numberOf(id) } });
      if (!found) throw apiError(404, 'NOT_FOUND');
      await this.dispatch.lockBooking(tx, found.id);
      const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id } });
      if (!b.pinLockedAt || b.status !== 'arrived_pickup') throw apiError(409, 'NOT_LOCKED');
      await tx.booking.update({
        where: { id: b.id },
        data: { pinTries: 0, pinLockedAt: null },
      });
      await tx.bookingEvent.create({
        data: { bookingId: b.id, kind: 'pin_unlocked', actorType: 'admin', actorId: staff.id },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'booking.pin_unlocked',
          category: 'booking',
          resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
          outcome: 'success',
          source: 'admin_dashboard',
          client,
          related: {
            bookingId: b.id,
            customerId: b.customerId,
            ...(b.driverId && { driverId: b.driverId }),
          },
        },
        tx,
      );
    });
  }

  // ——— How a step runs ———

  /**
   * Runs a step on the driver's trip, with the trip locked. Returns REPEAT when the
   * phone sent this step before (nothing is done again).
   */
  private async step<T>(
    driverId: string,
    meta: StepMeta,
    run: (tx: Tx, b: Booking, at: Date) => Promise<T>,
  ): Promise<T | typeof REPEAT> {
    return this.prisma.$transaction(
      async (tx) => {
        const found = await this.tripFor(tx, driverId);
        if (!found) {
          if (await this.sentBefore(tx, driverId, meta.opId)) return REPEAT;
          throw apiError(409, 'NO_TRIP');
        }
        await this.dispatch.lockBooking(tx, found.id);
        const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id } });
        if (b.driverId !== driverId) throw apiError(409, 'NO_TRIP');
        const seen = await tx.bookingEvent.findUnique({
          where: { bookingId_opId: { bookingId: b.id, opId: meta.opId } },
        });
        if (seen) return REPEAT;
        return run(tx, b, this.timeOf(b, meta));
      },
      { timeout: 15_000 },
    );
  }

  /**
   * Rating and "Not now" end the trip on the driver's phone. They leave no trip event, so
   * a repeat is recognised by the trip already being closed.
   */
  private async closing(driverId: string, run: (tx: Tx, b: Booking) => Promise<void>) {
    await this.prisma.$transaction(async (tx) => {
      const found = await this.tripFor(tx, driverId);
      if (!found) {
        const last = await tx.booking.findFirst({
          where: { driverId, status: 'completed' },
          orderBy: { completedAt: 'desc' },
        });
        if (last?.driverClosedAt) return; // already closed: a repeat
        throw apiError(409, 'WRONG_STATE');
      }
      await this.dispatch.lockBooking(tx, found.id);
      const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id } });
      if (b.status !== 'completed') throw apiError(409, 'WRONG_STATE');
      if (b.driverClosedAt) return;
      await run(tx, b);
      await tx.booking.update({ where: { id: b.id }, data: { driverClosedAt: new Date() } });
    });
  }

  /** When a step happened: now, or the phone's time for a step sent later (never in the future, never before the trip's last step). */
  private timeOf(b: Booking, meta: StepMeta) {
    const now = new Date();
    if (!meta.queued) return now;
    const floor = [b.acceptedAt, b.arrivedPickupAt, b.loadedAt, b.arrivedDropoffAt, b.deliveredAt]
      .filter((d): d is Date => d !== null)
      .reduce((a, d) => (d > a ? d : a), new Date(0));
    const t = new Date(meta.at);
    if (Number.isNaN(t.getTime()) || t > now) return now;
    return t < floor ? floor : t;
  }

  /** A step whose answer was lost after the trip moved on (it is no longer the driver's current trip). */
  private async sentBefore(tx: Tx, driverId: string, opId: string) {
    const recent = await tx.booking.findMany({
      where: { driverId },
      orderBy: { updatedAt: 'desc' },
      take: 3,
      select: { id: true },
    });
    for (const r of recent) {
      const e = await tx.bookingEvent.findUnique({
        where: { bookingId_opId: { bookingId: r.id, opId } },
      });
      if (e) return true;
    }
    return false;
  }

  private event(
    tx: Tx,
    b: Booking,
    kind: BookingEventKind,
    driverId: string,
    meta: StepMeta,
    at: Date,
    extra: { flag?: string | null; data?: Prisma.InputJsonObject } = {},
  ) {
    return tx.bookingEvent.create({
      data: {
        bookingId: b.id,
        kind,
        at,
        actorType: 'driver',
        actorId: driverId,
        opId: meta.opId,
        queued: Boolean(meta.queued),
        flag: extra.flag ?? null,
        ...(extra.data && { data: extra.data }),
      },
    });
  }

  /** When the server first saw a step of this kind (for the waiting clock). */
  private async seenAt(db: Db, bookingId: string, kind: BookingEventKind) {
    const e = await db.bookingEvent.findFirst({
      where: { bookingId, kind },
      orderBy: { receivedAt: 'asc' },
      select: { receivedAt: true },
    });
    return e?.receivedAt ?? null;
  }

  private async report(
    driverId: string,
    states: Booking['status'][],
    kind: 'no_pay_reported' | 'load_issue_reported',
    reason: string,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const b = await this.dispatch.currentTrip(tx, driverId);
      if (!b || !states.includes(b.status)) throw apiError(409, 'WRONG_STATE');
      const same = await tx.bookingEvent.findFirst({
        where: { bookingId: b.id, kind, actorId: driverId, data: { equals: { reason } } },
      });
      if (same) return;
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind,
          actorType: 'driver',
          actorId: driverId,
          data: { reason },
          flag: kind === 'no_pay_reported' ? 'The customer has not paid' : 'Load not as booked',
        },
      });
    });
  }

  // ——— PIN ———

  private pinMatches(b: Booking, typed: string) {
    const real = Buffer.from(this.dispatch.pinOf(b));
    const given = Buffer.from(typed);
    return real.length === given.length && real.length > 0 && timingSafeEqual(real, given);
  }

  /** Counts a wrong PIN (kept even though the step is refused). */
  private async wrongPin(tx: Tx, b: Booking, driverId: string) {
    const tries = b.pinTries + 1;
    const locked = tries >= PIN_TRIES;
    await tx.booking.update({
      where: { id: b.id },
      data: { pinTries: tries, ...(locked && { pinLockedAt: new Date() }) },
    });
    await tx.bookingEvent.create({
      data: {
        bookingId: b.id,
        kind: locked ? 'pin_locked' : 'pin_wrong',
        actorType: 'driver',
        actorId: driverId,
        ...(locked && { flag: 'Three wrong PINs: call the customer, then unlock it' }),
      },
    });
    return { triesLeft: PIN_TRIES - tries };
  }

  // ——— Photos ———

  /** Notes the photos a step names; the files follow by their upload links. */
  private async keepEvidence(tx: Tx, b: Booking, driverId: string, photos: EvidenceInfo[]) {
    for (const p of photos) {
      const had = await tx.tripEvidence.findUnique({
        where: { bookingId_phoneId: { bookingId: b.id, phoneId: p.id } },
      });
      if (had) {
        if (had.sha256 !== p.sha256) throw apiError(422, 'PHOTO_CHANGED');
        continue;
      }
      await tx.tripEvidence.create({
        data: {
          phoneId: p.id,
          bookingId: b.id,
          driverId,
          kind: p.kind,
          sha256: p.sha256,
          takenAt: new Date(p.takenAt),
          bytes: p.bytes,
        },
      });
    }
  }

  // ——— Where the truck is ———

  /**
   * Metres from the truck to the pin, from what the server believes (never the phone's
   * word alone, Spec §6). Live: the newest of the position the server accepted in the
   * last 2 minutes and the step's own position if it passes the same checks. Sent later:
   * the step's position if it is precise and in Ghana, else the trip's saved point
   * nearest that time. Null when nothing believable is known.
   */
  private async metresAway(
    tx: Tx,
    b: Booking,
    driverId: string,
    target: LatLng,
    meta: StepMeta,
    at: Date,
  ): Promise<number | null> {
    const candidates: LatLng[] = [];
    const pos = meta.position;
    const precise =
      pos && pos.accuracy !== null && pos.accuracy <= MAX_ACCURACY_M && inGhana(pos) ? pos : null;
    if (!meta.queued) {
      const p = await tx.driverPresence.findUnique({ where: { driverId } });
      const fresh =
        p?.online &&
        p.lat != null &&
        p.lng != null &&
        p.receivedAt &&
        p.receivedAt > new Date(Date.now() - FRESH_SECONDS * 1000);
      if (fresh) candidates.push({ latitude: p.lat!, longitude: p.lng! });
      if (precise) {
        const last =
          p?.lat != null && p.lng != null && p.locatedAt
            ? { latitude: p.lat, longitude: p.lng, at: p.locatedAt }
            : null;
        const why = checkPoint(
          { ...precise, accuracy: precise.accuracy ?? 0, at: at.toISOString() },
          last,
          new Date(),
        );
        if (!why || why === 'out_of_order') candidates.push(precise);
      }
    } else if (precise) {
      candidates.push(precise);
    } else {
      const near = await tx.$queryRaw<{ lat: number; lng: number }[]>`
        SELECT lat, lng FROM driver_location_points
        WHERE booking_id = ${b.id}::uuid
          AND recorded_at BETWEEN ${new Date(at.getTime() - 5 * 60_000)} AND ${new Date(at.getTime() + 5 * 60_000)}
        ORDER BY abs(extract(epoch FROM recorded_at - ${at}::timestamptz))
        LIMIT 1`;
      if (near[0]) candidates.push({ latitude: near[0].lat, longitude: near[0].lng });
    }
    if (candidates.length === 0) return null;
    return Math.min(...candidates.map((c) => straightKm(c, target) * 1000));
  }
}

/** Whole stars from 1 to 5, else 422 `BAD_STARS`. */
export function starsOf(n: number) {
  if (!Number.isInteger(n) || n < 1 || n > 5) throw apiError(422, 'BAD_STARS');
  return n;
}
