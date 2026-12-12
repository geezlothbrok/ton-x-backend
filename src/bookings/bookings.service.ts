import { staffMayCancel, staffMayClose } from './staff-trip.rules.js';
import { RoadLines, minutesLeft } from '../maps/road-lines.js';
import { SettingsService } from '../settings/settings.service.js';
import { createHash } from 'node:crypto';
import { regionOf } from '../campaigns/campaign.rules.js';
import { Injectable } from '@nestjs/common';
import { customerActor, formerName, staffDriverName, type TripDriver } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { loadPhotoLinks } from '../trips/load-photos.service.js';
import { DiscountsService } from '../discounts/discounts.service.js';
import { adjustmentView } from '../adjustments/adjustments.service.js';
import {
  ADJUSTMENT_DONE_WORDS,
  ADJUSTMENT_LABEL,
  cedisWords,
  limitsP,
} from '../adjustments/adjustment.rules.js';
import { netKeepP, netOwedP } from '../money/ledger.rules.js';
import { LateFeesService } from '../money/late-fees.service.js';
import { EligibilityService, journeyOf } from '../eligibility/eligibility.service.js';
import {
  Prisma,
  type AdjustmentKind,
  type Booking,
  type BookingStatus,
  type BookingStop,
  type GoodsKind,
  type WeightBand,
} from '../generated/prisma/client.js';
import { toCedis, toPesewas } from '../pricing/money.js';
import { PromosService } from '../promos/promos.service.js';
import { QuotesService, type SavedQuote } from '../quotes/quotes.service.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { DispatchService, WITH_DRIVER } from '../dispatch/dispatch.service.js';
import {
  LATER_CURRENT_MINUTES,
  minutesFor,
  roadKm,
  SEARCH_SECONDS,
  searchProgress,
} from '../dispatch/rules.js';
import { customerCancelled } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { tripPeople } from '../notifications/trip-people.js';
import { numberOf, tripNumber } from './trip-number.js';
import type {
  AdminBookingsQuery,
  CancelBody,
  CreateBookingBody,
  PlaceIn,
} from './bookings.schemas.js';
import { ukDate } from '../common/dates.js';

/**
 * A later pickup: at least an hour ahead, at most 7 days on, between 6:00 and 20:00 on the
 * quarter hour (D-083; the same window as staff bookings, D-040).
 */
export const LEAD_MINUTES = 60;
const LATER_DAYS = 7;
const FIRST_MINUTE = 6 * 60;
const LAST_MINUTE = 20 * 60;
/** Bookings per customer per hour. */
const BOOKINGS_PER_HOUR = 20;

export const DB_GOODS: Record<CreateBookingBody['goods']['kind'], GoodsKind> = {
  'spare-parts': 'spare_parts',
  furniture: 'furniture',
  food: 'food',
  building: 'building',
  vehicle: 'vehicle',
  container: 'container',
};
export const DB_WEIGHT: Record<CreateBookingBody['goods']['weight'], WeightBand> = {
  'under-1t': 'under_1t',
  '1-5t': 'one_to_5t',
  'over-5t': 'over_5t',
};
const GOODS_WORDS: Record<GoodsKind, string> = {
  spare_parts: 'Spare parts',
  furniture: 'Furniture',
  food: 'Food',
  building: 'Building',
  vehicle: 'Vehicle',
  container: 'Container',
};
const WEIGHT_WORDS: Record<WeightBand, string> = {
  under_1t: 'Under 1 t',
  one_to_5t: '1 to 5 t',
  over_5t: 'Over 5 t',
};

const OPEN: BookingStatus[] = ['requested', 'offered', 'no_driver_found'];
/**
 * A customer can cancel until the goods are loaded; once the driver is at the pickup, with
 * the late cancel fee (D-096).
 */
const CANCELLABLE: BookingStatus[] = [...OPEN, 'accepted', 'arrived_pickup'];
const CANCELLED: BookingStatus[] = ['cancelled_by_customer', 'cancelled_by_driver'];

export { tripNumber } from './trip-number.js';

const ymdOf = (d: Date) => d.toISOString().slice(0, 10);
const hhmmOf = (d: Date) => d.toISOString().slice(11, 16);

/** Same coordinate as the quote (the app sends back what it was quoted for). */
const same = (a: { latitude: number; longitude: number }, b: typeof a) =>
  Math.abs(a.latitude - b.latitude) < 1e-6 && Math.abs(a.longitude - b.longitude) < 1e-6;

/** Ghana time is UTC all year. */
function pickupAtOf(day: string, time: string): Date | null {
  const at = new Date(`${day}T${time}:00Z`);
  if (Number.isNaN(at.getTime()) || ymdOf(at) !== day) return null;
  const now = Date.now();
  const lastDay = ymdOf(new Date(now + LATER_DAYS * 86_400_000));
  if (at.getTime() < now + LEAD_MINUTES * 60_000 || day > lastDay) return null;
  const minutes = at.getUTCHours() * 60 + at.getUTCMinutes();
  if (minutes % 15 || minutes < FIRST_MINUTE || minutes > LAST_MINUTE) return null;
  return at;
}

/** The parts of a request that decide the booking, for the idempotency check. */
const hashOf = (body: CreateBookingBody) =>
  createHash('sha256').update(JSON.stringify(body)).digest('hex');

type WithStops = Booking & { stops: BookingStop[]; driver?: TripDriver | null };

/** A later load a driver took is theirs to drive when it is this close (D-051). */
const isCurrent = (b: Booking, now = Date.now()) =>
  !b.pickupAt || b.pickupAt.getTime() <= now + LATER_CURRENT_MINUTES * 60_000;

/**
 * Bookings (Phase 4 step 2, D-050). A booking keeps the prices of the quote it was made
 * from, is checked again for journey eligibility when it is made (Spec §18 D), and is
 * safe to send twice: the app's Idempotency-Key gives back the same booking.
 *
 * Finding a driver is dispatch's work (step 3, D-051): a booking for now is offered as
 * soon as it is saved; a later one 30 minutes before its pickup, unless a driver took it.
 */
@Injectable()
export class BookingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly quotes: QuotesService,
    private readonly eligibility: EligibilityService,
    private readonly promos: PromosService,
    private readonly limits: RateLimitService,
    private readonly dispatch: DispatchService,
    private readonly notifications: NotificationsService,
    private readonly discounts: DiscountsService,
    private readonly settings: SettingsService,
    private readonly roads: RoadLines,
    private readonly lateFees: LateFeesService,
    private readonly storage: StorageService,
  ) {}

  // ——— Customer ———

  async create(userId: string, key: string, body: CreateBookingBody, client: ClientInfo) {
    const requestHash = hashOf(body);
    const again = await this.byKey(userId, key, requestHash);
    if (again) return again;

    const hit = await this.limits.hit(`booking:${userId}`, BOOKINGS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_BOOKINGS', { retryAfter: hit.retryAfterSec });

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        customer: true,
        blocks: {
          where: {
            scope: 'customer',
            liftedAt: null,
            OR: [{ until: null }, { until: { gt: new Date() } }],
          },
        },
      },
    });
    if (!user?.customer || user.deletedAt) throw apiError(401, 'SESSION_ENDED');
    const [block] = user.blocks;
    if (block)
      throw apiError(403, 'BLOCKED', { ...(block.until && { until: block.until.toISOString() }) });

    const quote = await this.quotes.saved(userId, body.quoteId);
    if (!quote) throw apiError(409, 'QUOTE_ENDED');
    this.sameRoute(quote, body);
    // The region may have been turned off since the quote (D-037).
    const closed = await this.settings.closedRegionAt(
      body.pickup.coord.latitude,
      body.pickup.coord.longitude,
    );
    if (closed) throw apiError(422, 'REGION_CLOSED', { region: closed });
    const price = quote.prices[body.truckTypeId];
    const type = await this.prisma.truckType.findUnique({ where: { id: body.truckTypeId } });
    if (!price || !type || type.hidden) throw apiError(409, 'TRUCK_UNAVAILABLE');

    let pickupAt: Date | null = null;
    if (body.when.mode === 'later') {
      pickupAt = body.when.day && body.when.time ? pickupAtOf(body.when.day, body.when.time) : null;
      if (!pickupAt) throw apiError(422, 'INVALID', { field: 'when' });
    }

    try {
      const booking = await this.prisma.$transaction(async (tx) => {
        const verdict = (
          await this.eligibility.forTypes(
            [type.id],
            journeyOf(quote.distanceKm, quote.durationMin, {
              kind: body.goods.kind,
              weight: body.goods.weight,
            }),
            tx,
          )
        )[type.id];
        if (!verdict?.eligible)
          throw apiError(409, 'NOT_ELIGIBLE', { reason: verdict?.reason ?? 'none' });

        const subtotalP = price.totalP;
        let discountP: number;
        let promoId: string | null = null;
        // One at a time (D-033): a promo code, or else the customer's staff discounts, all
        // together. With a code the discounts wait for a later trip.
        let staffDiscountP = 0;
        let discountIds: string[] = [];
        if (body.promoCode) {
          const r = await this.promos.redeem(tx, userId, body.promoCode, {
            subtotalP,
            category: type.category,
          });
          discountP = r.discountP;
          promoId = r.promo.id;
        } else {
          const r = await this.discounts.take(tx, userId, subtotalP);
          staffDiscountP = r.discountP;
          discountIds = r.discountP > 0 ? r.ids : [];
          discountP = staffDiscountP;
        }
        const totalP = subtotalP - discountP;
        // Late cancel fees wait on the account and go on the cash once a trip starts (D-096);
        // the customer saw them in the total.
        const seenP = totalP + (await this.lateFees.pendingP(userId, tx));
        if (toPesewas(body.quotedTotal) !== seenP)
          throw apiError(409, 'PRICE_CHANGED', { total: toCedis(seenP) });

        const places: { kind: 'pickup' | 'stop' | 'dropoff'; p: PlaceIn }[] = [
          { kind: 'pickup', p: body.pickup },
          ...body.stops.map((p) => ({ kind: 'stop' as const, p })),
          { kind: 'dropoff', p: body.dropoff },
        ];
        const created = await tx.booking.create({
          data: {
            customerId: userId,
            truckTypeId: type.id,
            pickupRegion: regionOf(body.pickup.coord.latitude, body.pickup.coord.longitude),
            pickupAt,
            goodsKind: DB_GOODS[body.goods.kind],
            weight: DB_WEIGHT[body.goods.weight],
            helpers: body.goods.helpers,
            note: body.goods.note,
            distanceM: quote.distanceKm * 1000,
            durationS: quote.durationMin * 60,
            estimate: quote.estimate,
            baseFareP: price.baseP,
            distanceFareP: price.distanceP,
            helpersFareP: price.helpersP,
            subtotalP,
            discountP,
            staffDiscountP,
            totalP,
            feeBasisPoints: quote.feeBasisPoints,
            promoId,
            idempotencyKey: key,
            requestHash,
            // A load for now is offered straight away; a later one 30 minutes before pickup.
            searchEndsAt: pickupAt ? null : new Date(Date.now() + SEARCH_SECONDS * 1000),
            stops: {
              create: places.map(({ kind, p }, seq) => ({
                seq,
                kind,
                title: p.title,
                subtitle: p.subtitle,
                area: p.area ?? null,
                note: p.note ?? '',
                lat: p.coord.latitude,
                lng: p.coord.longitude,
              })),
            },
            events: {
              create: { kind: 'created', actorType: 'customer', actorId: userId },
            },
          },
        });
        if (promoId)
          await tx.promoRedemption.create({
            data: { promoId, customerId: userId, bookingId: created.id, discountP },
          });
        await this.discounts.markUsed(tx, discountIds, created.id);
        const id = tripNumber(created.number);
        await this.audit.write(
          {
            actor: customerActor(userId, user.customer?.fullName),
            action: 'booking.created',
            category: 'booking',
            resource: { type: 'booking', id: created.id, name: id },
            outcome: 'success',
            source: 'customer_app',
            changes: [
              { field: 'truck', label: 'Truck', before: null, after: type.name },
              { field: 'total', label: 'Total', before: null, after: `GH₵ ${toCedis(totalP)}` },
              ...(pickupAt
                ? [
                    {
                      field: 'pickupAt',
                      label: 'Pickup time',
                      before: null,
                      after: pickupAt.toISOString(),
                    },
                  ]
                : []),
              ...(body.promoCode
                ? [
                    {
                      field: 'promo',
                      label: 'Promo code',
                      before: null,
                      after: body.promoCode.toUpperCase(),
                    },
                  ]
                : []),
              ...(staffDiscountP > 0
                ? [
                    {
                      field: 'discount',
                      label: 'Discount',
                      before: null,
                      after: cedisWords(staffDiscountP),
                    },
                  ]
                : []),
            ],
            client,
            related: { bookingId: created.id, customerId: userId },
          },
          tx,
        );
        return created;
      });
      if (!booking.pickupAt) await this.dispatch.kick(booking.id);
      return { bookingId: tripNumber(booking.number) };
    } catch (e) {
      // The same booking sent twice at once: the second insert hits the unique key.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const done = await this.byKey(userId, key, requestHash);
        if (done) return done;
        throw apiError(409, 'PROMO_USED');
      }
      throw e;
    }
  }

  async summary(userId: string, id: string) {
    await this.dispatch.catchUpForRead(userId);
    return this.summaryOf(await this.own(userId, id));
  }

  async status(userId: string, id: string) {
    await this.dispatch.catchUpForRead(userId);
    const b = await this.own(userId, id);
    return { bookingId: id, status: this.customerStatus(b), progress: await this.progress(b) };
  }

  async cancel(userId: string, id: string, body: CancelBody, client: ClientInfo) {
    await this.cancelFor(userId, id, body, client);
    return { ok: true as const };
  }

  /** Cancels the customer's booking; answers the late cancel fee charged (pesewas, D-096). */
  private async cancelFor(userId: string, id: string, body: CancelBody, client: ClientInfo) {
    const number = numberOf(id);
    const result = await this.prisma.$transaction(async (tx) => {
      const found = await tx.booking.findFirst({ where: { number, customerId: userId } });
      if (!found) throw apiError(404, 'NOT_FOUND');
      // The same lock dispatch takes, so a driver cannot accept while this cancels.
      await this.dispatch.lockBooking(tx, found.id);
      const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id } });
      if (CANCELLED.includes(b.status)) return { feeP: 0 }; // already cancelled: nothing to do
      const now = new Date();
      // The driver is already at the pickup: the late cancel fee, as the customer agreed.
      let feeP = 0;
      if (b.status === 'arrived_pickup' && b.driverId) {
        const rules = await tx.pricingRules.findUniqueOrThrow({ where: { id: 1 } });
        feeP = rules.lateCancelP;
        if (feeP > 0 && (body.acceptFee === undefined || toPesewas(body.acceptFee) !== feeP))
          throw apiError(409, 'LATE_FEE', { fee: toCedis(feeP) });
      }
      await this.dispatch.release(tx, b.id);
      const { count } = await tx.booking.updateMany({
        where: { id: b.id, status: { in: CANCELLABLE } },
        data: {
          status: 'cancelled_by_customer',
          cancelledAt: now,
          cancelReason: body.reason?.code ?? null,
          cancelText: body.reason?.text ?? null,
        },
      });
      if (count === 0) throw apiError(409, 'WRONG_STATE');
      // The promo code can be used again on another booking, and staff discounts come back
      // for the next trip (D-033).
      await tx.promoRedemption.deleteMany({ where: { bookingId: b.id } });
      await this.discounts.giveBack(tx, [b.id]);
      if (feeP > 0 && b.driverId)
        await this.lateFees.record(
          tx,
          { id: b.id, customerId: b.customerId, driverId: b.driverId },
          feeP,
        );
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: 'cancelled',
          actorType: 'customer',
          actorId: userId,
          data: {
            ...(body.reason && { reason: body.reason.code }),
            ...(b.driverId && { hadDriver: true }),
            ...(feeP > 0 && { lateFeeP: feeP }),
          },
        },
      });
      // The driver who had the load is told, also with the app closed (D-058).
      if (b.driverId) {
        const p = await tripPeople(tx, b.id);
        await this.notifications.notify(tx, {
          userId: b.driverId,
          app: 'driver',
          draft: customerCancelled({ ...p, ...(feeP > 0 && { lateFee: toCedis(feeP) }) }),
          dedupeKey: `customer_cancelled:${b.id}`,
        });
      }
      await this.audit.write(
        {
          actor: customerActor(userId),
          action: 'booking.cancelled',
          category: 'booking',
          resource: { type: 'booking', id: b.id, name: id },
          outcome: 'success',
          source: 'customer_app',
          ...(body.reason && { reason: body.reason.code }),
          ...(feeP > 0 && {
            changes: [
              {
                field: 'lateFee',
                label: 'Late cancel fee',
                before: null,
                after: cedisWords(feeP),
              },
            ],
          }),
          client,
          related: {
            bookingId: b.id,
            customerId: userId,
            ...(b.driverId && { driverId: b.driverId }),
          },
        },
        tx,
      );
      return { feeP };
    });
    return result.feeP;
  }

  /** COnWay and CArrived "Cancel trip": with the late cancel fee at the pickup (D-096). */
  async cancelTrip(userId: string, id: string, body: CancelBody, client: ClientInfo) {
    const feeP = await this.cancelFor(userId, id, body, client);
    return { ok: true as const, fee: toCedis(feeP) };
  }

  /** "Try again" after no driver was found: a new search at the same price. */
  async retry(userId: string, id: string) {
    await this.dispatch.catchUp(userId);
    const b = await this.own(userId, id);
    const { count } = await this.prisma.booking.updateMany({
      where: { id: b.id, status: 'no_driver_found', pickupAt: null },
      data: { status: 'requested', ...this.dispatch.newRound(null) },
    });
    if (count === 0) throw apiError(409, 'WRONG_STATE');
    await this.prisma.bookingEvent.create({
      data: { bookingId: b.id, kind: 'search_started', actorType: 'customer', actorId: userId },
    });
    await this.dispatch.kick(b.id);
    return { bookingId: id };
  }

  /** CScheduled "Change time". */
  async reschedule(
    userId: string,
    id: string,
    when: { day: string; time: string },
    client: ClientInfo,
  ) {
    const pickupAt = pickupAtOf(when.day, when.time);
    if (!pickupAt) throw apiError(422, 'INVALID', { field: 'when' });
    await this.dispatch.catchUp(userId);
    const own = await this.own(userId, id);
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.dispatch.lockBooking(tx, own.id);
      const b = await tx.booking.findUniqueOrThrow({ where: { id: own.id } });
      // A driver who took the load agreed to the old time: it goes back to the list of
      // later loads (D-051). Within the hour the driver is on the way: too late to move it.
      const open = b.status === 'requested' || b.status === 'offered';
      const taken = b.status === 'accepted' && !isCurrent(b);
      if (!b.pickupAt || !(open || taken)) throw apiError(409, 'WRONG_STATE');
      await this.dispatch.release(tx, b.id);
      await tx.booking.update({
        where: { id: b.id },
        data: {
          pickupAt,
          status: 'requested',
          // The search starts again 30 minutes before the new time.
          searchEndsAt: null,
          ...(taken && { driverId: null, vehicleId: null, acceptedAt: null, assignedById: null }),
        },
      });
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: 'rescheduled',
          actorType: 'customer',
          actorId: userId,
          data: {
            from: b.pickupAt.toISOString(),
            to: pickupAt.toISOString(),
            ...(taken && { driverReleased: true }),
          },
        },
      });
      await this.audit.write(
        {
          actor: customerActor(userId),
          action: 'booking.rescheduled',
          category: 'booking',
          resource: { type: 'booking', id: b.id, name: id },
          outcome: 'success',
          source: 'customer_app',
          changes: [
            {
              field: 'pickupAt',
              label: 'Pickup time',
              before: b.pickupAt?.toISOString() ?? null,
              after: pickupAt.toISOString(),
            },
          ],
          client,
          related: {
            bookingId: b.id,
            customerId: userId,
            ...(taken && b.driverId && { driverId: b.driverId }),
          },
        },
        tx,
      );
      return tx.booking.findUniqueOrThrow({ where: { id: b.id }, include: { stops: true } });
    });
    return this.summaryOf(updated);
  }

  /**
   * The Trips tab. Active: trips with a driver on the way, and bookings for later that
   * are still on (with the driver's name once one took it). Past: cancelled bookings,
   * newest first (finished trips come with step 4).
   */
  async trips(userId: string, scope: 'active' | 'past') {
    await this.dispatch.catchUpForRead(userId);
    const rows = await this.prisma.booking.findMany({
      where:
        scope === 'active'
          ? {
              customerId: userId,
              OR: [
                { status: { in: ['requested', 'offered'] }, pickupAt: { not: null } },
                { status: { in: [...WITH_DRIVER] } },
              ],
            }
          : { customerId: userId, status: { in: [...CANCELLED, 'completed', 'disputed'] } },
      orderBy: scope === 'active' ? { pickupAt: 'asc' } : { createdAt: 'desc' },
      include: {
        stops: { orderBy: { seq: 'asc' } },
        truckType: true,
        driver: { select: { driver: { select: { fullName: true } } } },
        lateFee: { select: { amountP: true, removedAt: true } },
      },
      take: 100,
    });
    const now = Date.now();
    // D-096: a late cancel fee from an earlier trip, taken by the next trip that starts.
    const pendingP = scope === 'active' ? await this.lateFees.pendingP(userId) : 0;
    // Where the trucks of moving trips are, for the minutes on the orange card.
    const moving = rows.filter(
      (b) => b.driverId && (b.status === 'accepted' || b.status === 'in_transit'),
    );
    const positions = new Map(
      (moving.length
        ? await this.prisma.driverPresence.findMany({
            where: { driverId: { in: moving.map((b) => b.driverId as string) } },
            select: { driverId: true, lat: true, lng: true },
          })
        : []
      ).map((p) => [p.driverId, p]),
    );
    const out = [];
    for (const b of rows) {
      const { pickup, dropoff } = this.ends(b.stops);
      const stage = LIST_STAGE[b.status];
      const onTheWay = stage !== undefined && (b.status !== 'accepted' || isCurrent(b, now));
      const p = b.driverId ? positions.get(b.driverId) : undefined;
      const target = stage === 'to_pickup' ? pickup : stage === 'in_transit' ? dropoff : undefined;
      const truck = p?.lat != null && p.lng != null ? { latitude: p.lat, longitude: p.lng } : null;
      // The same minutes as the trip screen: by the road line when there is one (D-076),
      // else the estimate (D-051), to the pickup or the drop-off.
      const lines =
        onTheWay && truck && (stage === 'to_pickup' || stage === 'in_transit')
          ? await this.roads.forTrip(b, stage, truck)
          : null;
      const etaMin =
        onTheWay && target && truck
          ? lines
            ? minutesLeft(lines)
            : minutesFor(roadKm(truck, { latitude: target.lat, longitude: target.lng }))
          : undefined;
      const firstName = b.driver?.driver?.fullName?.trim().split(/\s+/)[0];
      // Closed as not paid (DISPUTED) is a delivered trip on the customer's list.
      const done = b.status === 'completed' || b.status === 'disputed';
      out.push({
        id: tripNumber(b.number),
        listStatus:
          scope === 'past'
            ? done
              ? ('delivered' as const)
              : ('cancelled' as const)
            : onTheWay
              ? ('active' as const)
              : ('scheduled' as const),
        pickup: placeOut(pickup),
        dropoff: placeOut(dropoff),
        truckName: b.truckType.name,
        truckImage: b.truckType.art ?? '',
        // Cancelling before the driver arrived is free; after, the late cancel fee (D-096).
        total:
          scope === 'active'
            ? toCedis(b.totalP + (b.loadedAt ? 0 : pendingP))
            : done
              ? toCedis(b.totalP)
              : b.lateFee && !b.lateFee.removedAt
                ? toCedis(b.lateFee.amountP)
                : 0,
        date: (scope === 'active' ? (b.pickupAt ?? b.createdAt) : b.createdAt).toISOString(),
        ...(onTheWay && stage && { tripStatus: stage }),
        ...(firstName && { driverFirstName: firstName }),
        ...(etaMin !== undefined && { etaMin }),
      });
    }
    return out;
  }

  // ——— Admin ———

  async adminList(q: AdminBookingsQuery) {
    await this.dispatch.catchUpForRead();
    const where: Prisma.BookingWhereInput = {
      createdAt: { gte: periodStart(q.period) },
      AND: [adminStatusWhere(q.status), searchWhere(q.q)],
      // Trips with a money change waiting for a second admin (D-032).
      ...(q.money === 'waiting' && { adjustments: { some: { status: 'waiting_approval' } } }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: q.limit,
        include: {
          stops: { orderBy: { seq: 'asc' } },
          truckType: true,
          customer: { include: { customer: true } },
        },
      }),
      this.prisma.booking.count({ where }),
    ]);
    return {
      rows: rows.map((b) => {
        const { pickup, dropoff } = this.ends(b.stops);
        return {
          id: tripNumber(b.number),
          customer: b.customer.customer?.fullName ?? 'Customer',
          truck: b.truckType.name,
          route: `${areaOf(pickup)} to ${areaOf(dropoff)}`,
          status: adminStatus(b),
          fare: CANCELLED.includes(b.status) ? 0 : toCedis(b.totalP),
          createdAt: b.createdAt.toISOString(),
        };
      }),
      total,
    };
  }

  async adminOne(id: string) {
    await this.dispatch.catchUpForRead();
    const b = await this.prisma.booking.findUnique({
      where: { number: numberOf(id) },
      include: {
        stops: { orderBy: { seq: 'asc' } },
        truckType: true,
        customer: { include: { customer: true } },
        events: { orderBy: { at: 'asc' } },
        lateFee: { select: { amountP: true, removedAt: true, chargedBookingId: true } },
        driver: {
          select: {
            id: true,
            phone: true,
            formerDriverName: true,
            driver: { include: { presence: true } },
          },
        },
        vehicle: true,
        adjustments: {
          orderBy: { createdAt: 'asc' },
          include: {
            requestedBy: { select: { fullName: true } },
            decidedBy: { select: { fullName: true } },
          },
        },
      },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    const staffIds = [
      ...new Set([
        ...b.events.filter((e) => e.actorType === 'admin').map((e) => e.actorId),
        ...b.adjustments.map((a) => a.requestedById),
      ]),
    ];
    const driverIds = [
      ...new Set(
        b.events
          .map(
            (e) =>
              (e.data as { driverId?: string } | null)?.driverId ??
              (e.actorType === 'driver' ? e.actorId : null),
          )
          .filter((x): x is string => Boolean(x)),
      ),
    ];
    const [staff, drivers] = await Promise.all([
      this.prisma.staff.findMany({
        where: { id: { in: staffIds.filter((x): x is string => Boolean(x)) } },
        select: { id: true, fullName: true },
      }),
      this.prisma.driverProfile.findMany({
        where: { userId: { in: driverIds } },
        select: { userId: true, fullName: true },
      }),
    ]);
    const names: Names = {
      staff: new Map(staff.map((x) => [x.id, x.fullName])),
      driver: new Map(drivers.map((x) => [x.userId, x.fullName ?? 'Driver'])),
    };
    // Drivers who deleted their account since: the name kept for staff (D-081).
    const gone = driverIds.filter((id) => !names.driver.has(id));
    if (gone.length > 0) {
      const kept = await this.prisma.user.findMany({
        where: { id: { in: gone } },
        select: { id: true, formerDriverName: true },
      });
      const keptName = new Map(kept.map((u) => [u.id, u.formerDriverName]));
      for (const id of gone) names.driver.set(id, formerName(keptName.get(id)));
    }
    const p = b.driver?.driver?.presence;
    const { pickup, dropoff } = this.ends(b.stops);
    const made = b.events.find((e) => e.kind === 'created');
    const bookedBy =
      made?.actorType === 'admin' && made.actorId ? names.staff.get(made.actorId) : undefined;
    // Promos and staff discounts are paid by TON X: the driver's share is worked out on the
    // fare before them, and the discount comes off what the driver owes (D-050). A lower
    // driver fee from staff comes off too, and the driver keeps it.
    const [heldP, s] = await Promise.all([
      this.discounts.heldP(this.prisma, b.customerId),
      this.settings.current(),
    ]);
    // "Most discount on one trip" from Settings, as the change itself checks it (D-037).
    const limits = limitsP(b, b.adjustments, heldP, s.maxDiscountP);
    const waiting = adminStatus(b) === 'no_driver';
    // The road line the trip maps keep for this driver's drive to the drop-off (D-076).
    const roadLine = b.driverId ? await this.roads.keptLine(b.id, b.driverId, 'in_transit') : null;
    return {
      id: tripNumber(b.number),
      status: adminStatus(b),
      createdAt: b.createdAt.toISOString(),
      customer: {
        id: b.customerId,
        name: b.customer.customer?.fullName ?? 'Customer',
        phone: b.customer.phone ?? '',
      },
      truck: { type: b.truckType.name, ...(b.truckType.art && { art: b.truckType.art }) },
      pickup: adminPlace(pickup),
      dropoff: adminPlace(dropoff),
      load: { goods: GOODS_WORDS[b.goodsKind], weight: WEIGHT_WORDS[b.weight], helpers: b.helpers },
      loadPhotos: await loadPhotoLinks(this.prisma, this.storage, b.id),
      money: {
        fare: toCedis(b.subtotalP),
        cashToCollect: toCedis(b.totalP),
        feePct: b.feeBasisPoints / 100,
        // Closed as not paid: no fee on it (only completed trips carry fees) and no cash kept.
        feeDriverOwes: b.status === 'disputed' ? 0 : toCedis(netOwedP(b)),
        driverKeeps: b.status === 'disputed' ? 0 : toCedis(netKeepP(b)),
        waitingFee: toCedis(b.waitingFeeP),
        ...(b.lateFeeP > 0 && { lateFee: toCedis(b.lateFeeP) }),
        ...(b.lateFee && {
          lateCancelFee: {
            amount: toCedis(b.lateFee.amountP),
            state: b.lateFee.removedAt
              ? ('removed' as const)
              : b.lateFee.chargedBookingId
                ? ('collecting' as const)
                : ('owed' as const),
          },
        }),
        adjustments: b.adjustments.map(adjustmentView),
        limits: {
          discount: toCedis(limits.discount),
          lower_fee: toCedis(limits.lower_fee),
          cash_refund: toCedis(limits.cash_refund),
        },
        secondAdminOver: toCedis(s.secondAdminOverP),
      },
      events: b.events.map((e) => ({
        at: e.at.toISOString(),
        text: eventWords(e, b.pickupAt, names),
        ...(e.flag && { flag: e.flag }),
        ...(e.queued && { queued: true }),
      })),
      route: b.stops.map((s) => ({ lat: s.lat, lng: s.lng })),
      ...(roadLine && { routePolyline: roadLine }),
      ...(b.driver &&
        b.vehicle && {
          driver: {
            id: b.driver.id,
            name: staffDriverName(b.driver),
            // A former driver's number is not shown, even while their customer account stays.
            phone: (b.driver.driver && b.driver.phone) ?? '',
            plate: b.vehicle.plate,
          },
        }),
      // Where the driver's truck is, while the driver has the load and is online.
      ...(b.driver?.driver &&
        p?.online &&
        p.lat != null &&
        p.lng != null &&
        !CANCELLED.includes(b.status) && {
          truckAt: { position: { lat: p.lat, lng: p.lng }, heading: p.heading ?? 0 },
        }),
      ...(waiting && { waitingSince: b.searchStartedAt.toISOString() }),
      ...(b.pickupAt && { pickupAt: b.pickupAt.toISOString() }),
      ...(b.note && { note: b.note }),
      ...(bookedBy && { bookedBy }),
      ...(b.pinLockedAt && b.status === 'arrived_pickup' && { pinLocked: true }),
      // Staff tools on the trip page (D-053 follow-ups); the server checks again.
      ...(staffMayCancel(b.status) && { cancellable: true }),
      ...(staffMayClose(b.status) && { closable: true }),
      ...(b.status === 'disputed' && { unpaid: true }),
    };
  }

  // ——— Shared ———

  private async byKey(userId: string, key: string, requestHash: string) {
    const b = await this.prisma.booking.findUnique({
      where: { customerId_idempotencyKey: { customerId: userId, idempotencyKey: key } },
    });
    if (!b) return null;
    if (b.requestHash !== requestHash) throw apiError(422, 'IDEMPOTENCY_KEY_REUSED');
    return { bookingId: tripNumber(b.number) };
  }

  /** The places must be the ones quoted (Spec §18 H: a route changed after the check). */
  private sameRoute(q: SavedQuote, body: CreateBookingBody) {
    const ok =
      same(q.body.pickup, body.pickup.coord) &&
      same(q.body.dropoff, body.dropoff.coord) &&
      q.body.stops.length === body.stops.length &&
      q.body.stops.every((s, i) => same(s, body.stops[i].coord)) &&
      q.body.helpers === body.goods.helpers;
    if (!ok) throw apiError(409, 'ROUTE_CHANGED');
  }

  private async own(userId: string, id: string): Promise<WithStops> {
    const b = await this.prisma.booking.findFirst({
      where: { number: numberOf(id), customerId: userId },
      include: {
        stops: { orderBy: { seq: 'asc' } },
        driver: { select: { driver: { select: { fullName: true } } } },
      },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    return b;
  }

  private ends(stops: BookingStop[]) {
    const sorted = [...stops].sort((a, b) => a.seq - b.seq);
    return { pickup: sorted[0], dropoff: sorted[sorted.length - 1], middle: sorted.slice(1, -1) };
  }

  private summaryOf(b: WithStops) {
    const { pickup, dropoff, middle } = this.ends(b.stops);
    return {
      bookingId: tripNumber(b.number),
      truckTypeId: b.truckTypeId,
      pickup: placeOut(pickup),
      dropoff: placeOut(dropoff),
      stops: middle.map(placeOut),
      total: toCedis(b.totalP),
      distanceKm: Math.round(b.distanceM / 1000),
      when: b.pickupAt
        ? { mode: 'later' as const, day: ymdOf(b.pickupAt), time: hhmmOf(b.pickupAt) }
        : { mode: 'now' as const },
      // A driver took the later load (CScheduled "Your driver has been told").
      ...(b.driverId &&
        !CANCELLED.includes(b.status) &&
        b.driver?.driver?.fullName && {
          driverName: b.driver.driver.fullName,
        }),
      ...(CANCELLED.includes(b.status) && { cancelled: true }),
    };
  }

  private customerStatus(b: Booking) {
    if (CANCELLED.includes(b.status)) return 'cancelled' as const;
    if (b.status === 'no_driver_found') return 'no_driver' as const;
    if (b.status === 'requested' || b.status === 'offered')
      return b.pickupAt ? ('scheduled' as const) : ('searching' as const);
    // A later load a driver took stays "booked for later" until the hour before pickup.
    if (b.status === 'accepted' && !isCurrent(b)) return 'scheduled' as const;
    return 'driver_found' as const;
  }

  private async progress(b: Booking) {
    if ((b.status !== 'requested' && b.status !== 'offered') || b.pickupAt) return 1;
    const tried = await this.prisma.bookingOffer.count({
      where: { bookingId: b.id, round: b.searchStartedAt },
    });
    return searchProgress(tried, b.searchStartedAt, b.searchEndsAt, new Date());
  }
}

function placeOut(s: BookingStop) {
  return {
    id: s.id,
    title: s.title,
    subtitle: s.subtitle,
    ...(s.area && { area: s.area }),
    coord: { latitude: s.lat, longitude: s.lng },
    ...(s.note && { note: s.note }),
  };
}

/** Short name for "Kasoa to Nsawam". */
const areaOf = (s: BookingStop) => s.area ?? s.title;

const adminPlace = (s: BookingStop) => ({
  address: s.subtitle ? `${s.title}, ${s.subtitle}` : s.title,
  area: areaOf(s),
  at: { lat: s.lat, lng: s.lng },
});

/** The customer's trip stage on the Trips tab, while a driver has the load. */
const LIST_STAGE: Partial<
  Record<BookingStatus, 'to_pickup' | 'at_pickup' | 'in_transit' | 'at_dropoff' | 'delivered'>
> = {
  accepted: 'to_pickup',
  arrived_pickup: 'at_pickup',
  in_transit: 'in_transit',
  arrived_dropoff: 'at_dropoff',
  delivered: 'delivered',
};

/** The dashboard's status words (ABookings). */
function adminStatus(b: Booking) {
  switch (b.status) {
    case 'requested':
      // A later load waits quietly until its search starts 30 minutes before pickup.
      return b.pickupAt && !b.searchEndsAt ? ('scheduled' as const) : ('no_driver' as const);
    case 'offered':
    case 'no_driver_found':
      return 'no_driver' as const;
    case 'accepted':
      return isCurrent(b) ? ('to_pickup' as const) : ('scheduled' as const);
    case 'arrived_pickup':
      return 'at_pickup' as const;
    case 'in_transit':
      return 'on_the_way' as const;
    case 'arrived_dropoff':
      return 'at_dropoff' as const;
    case 'cancelled_by_customer':
    case 'cancelled_by_driver':
      return 'cancelled' as const;
    default:
      return 'delivered' as const;
  }
}

/**
 * A load for now booked by staff with "I will choose the driver" that nobody was given yet:
 * no search runs, so it waits until staff give it to a driver (D-052, D-099).
 */
export const KEPT_FOR_STAFF = {
  status: 'requested',
  pickupAt: null,
  searchEndsAt: null,
} as const satisfies Prisma.BookingWhereInput;

export function adminStatusWhere(f: AdminBookingsQuery['status']): Prisma.BookingWhereInput {
  switch (f) {
    case 'all':
      return {};
    case 'no_driver':
      return {
        OR: [
          { status: 'requested', searchEndsAt: { not: null } },
          { status: 'requested', pickupAt: null },
          { status: { in: ['offered', 'no_driver_found'] } },
        ],
      };
    case 'scheduled':
      return {
        OR: [
          { status: 'requested', pickupAt: { not: null }, searchEndsAt: null },
          { status: 'accepted', pickupAt: { gt: laterThan() } },
        ],
      };
    case 'to_pickup':
      return { status: { in: ['accepted', 'arrived_pickup'] }, OR: currentOnly() };
    case 'on_the_way':
      return { status: { in: ['in_transit', 'arrived_dropoff'] } };
    case 'delivered':
      return { status: { in: ['delivered', 'completed', 'disputed'] } };
    case 'cancelled':
      return { status: { in: CANCELLED } };
  }
}

/** Ghana time is UTC. */
function periodStart(p: AdminBookingsQuery['period']) {
  const now = new Date();
  if (p === 'today') return new Date(ymdOf(now));
  if (p === 'month') return new Date(`${ymdOf(now).slice(0, 7)}-01`);
  return new Date(now.getTime() - 7 * 86_400_000);
}

/** A later load a driver took counts as "to pickup" from an hour before (D-051). */
const laterThan = () => new Date(Date.now() + LATER_CURRENT_MINUTES * 60_000);
const currentOnly = (): Prisma.BookingWhereInput[] => [
  { pickupAt: null },
  { pickupAt: { lte: laterThan() } },
];

/** Trip number ("TX-20501", "20501"), the customer's name or the truck's plate. */
function searchWhere(q: string): Prisma.BookingWhereInput {
  if (!q) return {};
  const n = /^(?:TX-?)?(\d{1,9})$/i.exec(q);
  if (n) return { number: Number(n[1]) };
  return {
    OR: [
      { customer: { customer: { fullName: { contains: q, mode: 'insensitive' } } } },
      { vehicle: { plate: { contains: q.replace(/\s+/g, ' '), mode: 'insensitive' } } },
    ],
  };
}

interface Names {
  staff: Map<string, string>;
  driver: Map<string, string>;
}

const NO_PAY_WORDS: Record<string, string> = {
  no_cash: 'no cash',
  price_dispute: 'says the price is wrong',
  part_paid: 'paid only part',
  customer_gone: 'left or not answering',
};
const LOAD_ISSUE_WORDS: Record<string, string> = {
  too_heavy: 'too heavy',
  too_big: 'too big',
  not_allowed: 'goods not allowed',
  customer_absent: 'customer not there',
  more_helpers: 'needs more helpers',
};

function eventWords(
  e: { kind: string; data: Prisma.JsonValue; actorType: string; actorId: string | null },
  pickupAt: Date | null,
  names: Names,
) {
  const { kind } = e;
  const d = (e.data ?? {}) as Record<string, string | boolean | null>;
  const driver = (id?: unknown) =>
    (typeof id === 'string' && names.driver.get(id)) ||
    (e.actorType === 'driver' && e.actorId && names.driver.get(e.actorId)) ||
    'a driver';
  const staff = (e.actorId && names.staff.get(e.actorId)) || 'staff';
  const at = (iso?: string | null) =>
    iso
      ? ukDate(new Date(iso), {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
          hour: 'numeric',
          minute: '2-digit',
          timeZone: 'UTC',
        })
      : '';
  switch (kind) {
    case 'created':
      // Staff booking for someone on the phone (D-040).
      if (e.actorType === 'admin')
        return pickupAt
          ? `Booked for later by ${staff} for a caller`
          : `Booked by ${staff} for a caller`;
      return pickupAt ? 'Booked for later by the customer' : 'Booked by the customer';
    case 'search_started':
      return 'Looking for a driver again';
    case 'no_driver_found':
      return 'No driver found';
    case 'rescheduled':
      return d.driverReleased
        ? `Pickup time changed to ${at(d.to as string)}; the driver was released`
        : `Pickup time changed to ${at(d.to as string)}`;
    case 'cancelled':
      // Staff cancelled from the trip page (D-053 follow-up; wording for approval).
      if (e.actorType === 'admin')
        return `Cancelled by ${staff} for ${d.by === 'driver' ? 'the driver or truck' : 'the customer'}: ${String(d.reason ?? '')}`;
      return d.hadDriver
        ? 'Cancelled by the customer after a driver accepted'
        : 'Cancelled by the customer';
    case 'offered':
      return `Offered to ${driver(d.driverId)}`;
    case 'offer_declined':
      return `${driver(d.driverId)} skipped it`;
    case 'offer_expired':
      return `${driver(d.driverId)} did not answer in time`;
    case 'accepted':
      return `Accepted by ${driver(d.driverId)}`;
    case 'taken_ahead':
      return `Taken ahead of time by ${driver(d.driverId)}`;
    case 'given_back':
      return `Given back by ${driver(d.driverId)}`;
    case 'assigned':
      return `Given to ${driver(d.driverId)} by ${staff}`;
    case 'driver_changed':
      return `Driver changed to ${driver(d.driverId)} by ${staff}`;
    case 'driver_cancelled':
      return `${driver(d.driverId)} cancelled; looking for another driver`;
    // The trip (D-053)
    case 'arrived_pickup':
      return 'The driver arrived at the pickup';
    case 'loading_done':
      return 'The customer said loading is done';
    case 'pin_wrong':
      return 'The driver typed a wrong loading PIN';
    case 'pin_locked':
      return 'Loading PIN locked after three wrong tries';
    case 'pin_unlocked':
      return `Loading PIN unlocked by ${staff}`;
    case 'loaded':
      return 'Loaded; on the way to the drop-off';
    case 'arrived_dropoff':
      return 'The driver arrived at the drop-off';
    case 'delivered':
      return d.receivedBy ? `Delivered; received by ${String(d.receivedBy)}` : 'Delivered';
    case 'customer_paid':
      return 'The customer said they paid';
    case 'completed':
      return e.actorType === 'admin'
        ? `${staff} recorded the cash; trip completed`
        : 'The driver confirmed the cash; trip completed';
    case 'cash_checked':
      return `Cash checked by ${staff}: ${String(d.how ?? '')}`;
    case 'closed_unpaid':
      return `Closed as not paid by ${staff}: ${String(d.reason ?? '')}`;
    case 'no_pay_reported':
      return `The driver reported no payment (${NO_PAY_WORDS[String(d.reason)] ?? 'other'})`;
    case 'load_issue_reported':
      return `The driver reported a load problem (${LOAD_ISSUE_WORDS[String(d.reason)] ?? 'other'})`;
    case 'receiver_shared':
      return 'The customer named someone else to receive the goods';
    // Money changes by staff (ARefund, D-032; wording for approval)
    case 'money_adjusted':
      return `${staff} ${ADJUSTMENT_DONE_WORDS[d.kind as AdjustmentKind] ?? 'changed money by'} ${cedisWords(Number(d.amountP))}`;
    case 'adjustment_requested':
      return `${staff} asked for a ${cedisWords(Number(d.amountP))} change (${ADJUSTMENT_LABEL[d.kind as AdjustmentKind]?.toLowerCase() ?? 'money'}); waiting for a second admin`;
    case 'adjustment_approved': {
      const asker = names.staff.get(String(d.requestedById)) ?? 'staff';
      return `${staff} approved: ${asker} ${ADJUSTMENT_DONE_WORDS[d.kind as AdjustmentKind] ?? 'changed money by'} ${cedisWords(Number(d.amountP))}`;
    }
    case 'adjustment_declined':
      // A discount waiting for approval ends when the customer deletes their account.
      if (d.reason === 'account_deleted')
        return `The ${cedisWords(Number(d.amountP))} discount ended: the customer deleted their account; nothing changed`;
      return `${staff} declined the ${cedisWords(Number(d.amountP))} change; nothing changed`;
    default:
      return kind;
  }
}
