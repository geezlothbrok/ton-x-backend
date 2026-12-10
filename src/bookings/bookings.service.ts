import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { customerActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { EligibilityService, journeyOf } from '../eligibility/eligibility.service.js';
import {
  Prisma,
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
import type {
  AdminBookingsQuery,
  CancelBody,
  CreateBookingBody,
  PlaceIn,
} from './bookings.schemas.js';

/**
 * How long a booking for now looks for a driver before "No driver found". Dispatch
 * (step 3) will offer it to one driver at a time inside this window (5 × 20 s, D-049).
 */
export const SEARCH_SECONDS = 120;
/** A later pickup must be at least this far ahead (CSchedule), and at most 2 days on. */
export const LEAD_MINUTES = 60;
const LATER_DAYS = 2;
/** Bookings per customer per hour. */
const BOOKINGS_PER_HOUR = 20;

const DB_GOODS: Record<CreateBookingBody['goods']['kind'], GoodsKind> = {
  'spare-parts': 'spare_parts',
  furniture: 'furniture',
  food: 'food',
  building: 'building',
  vehicle: 'vehicle',
  container: 'container',
};
const DB_WEIGHT: Record<CreateBookingBody['goods']['weight'], WeightBand> = {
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

const OPEN: BookingStatus[] = ['requested', 'no_driver_found'];
const CANCELLED: BookingStatus[] = ['cancelled_by_customer', 'cancelled_by_driver'];

/** "TX-20501" ↔ 20501. */
export const tripNumber = (n: number) => `TX-${n}`;
const numberOf = (id: string) => {
  const m = /^TX-(\d{1,9})$/.exec(id);
  if (!m) throw apiError(404, 'NOT_FOUND');
  return Number(m[1]);
};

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
  return at;
}

/** The parts of a request that decide the booking, for the idempotency check. */
const hashOf = (body: CreateBookingBody) =>
  createHash('sha256').update(JSON.stringify(body)).digest('hex');

type WithStops = Booking & { stops: BookingStop[] };

/**
 * Bookings (Phase 4 step 2, D-050). A booking keeps the prices of the quote it was made
 * from, is checked again for journey eligibility when it is made (Spec §18 D), and is
 * safe to send twice: the app's Idempotency-Key gives back the same booking.
 *
 * Until dispatch exists (step 3) nobody is offered a booking, so a booking for now ends
 * as "No driver found" after SEARCH_SECONDS, and a later one when its time passes.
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
        let discountP = 0;
        let promoId: string | null = null;
        if (body.promoCode) {
          const r = await this.promos.redeem(tx, userId, body.promoCode, {
            subtotalP,
            category: type.category,
          });
          discountP = r.discountP;
          promoId = r.promo.id;
        }
        const totalP = subtotalP - discountP;
        if (toPesewas(body.quotedTotal) !== totalP)
          throw apiError(409, 'PRICE_CHANGED', { total: toCedis(totalP) });

        const places: { kind: 'pickup' | 'stop' | 'dropoff'; p: PlaceIn }[] = [
          { kind: 'pickup', p: body.pickup },
          ...body.stops.map((p) => ({ kind: 'stop' as const, p })),
          { kind: 'dropoff', p: body.dropoff },
        ];
        const created = await tx.booking.create({
          data: {
            customerId: userId,
            truckTypeId: type.id,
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
            totalP,
            feeBasisPoints: quote.feeBasisPoints,
            promoId,
            idempotencyKey: key,
            requestHash,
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
            ],
            client,
            related: { bookingId: created.id, customerId: userId },
          },
          tx,
        );
        return created;
      });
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
    await this.settle(userId);
    return this.summaryOf(await this.own(userId, id));
  }

  async status(userId: string, id: string) {
    await this.settle(userId);
    const b = await this.own(userId, id);
    return { bookingId: id, status: this.customerStatus(b), progress: this.progress(b) };
  }

  async cancel(userId: string, id: string, body: CancelBody, client: ClientInfo) {
    const number = numberOf(id);
    await this.prisma.$transaction(async (tx) => {
      const b = await tx.booking.findFirst({ where: { number, customerId: userId } });
      if (!b) throw apiError(404, 'NOT_FOUND');
      if (CANCELLED.includes(b.status)) return; // already cancelled: nothing to do
      const now = new Date();
      const { count } = await tx.booking.updateMany({
        where: { id: b.id, status: { in: OPEN } },
        data: {
          status: 'cancelled_by_customer',
          cancelledAt: now,
          cancelReason: body.reason?.code ?? null,
          cancelText: body.reason?.text ?? null,
        },
      });
      if (count === 0) throw apiError(409, 'WRONG_STATE');
      // The promo code can be used again on another booking.
      await tx.promoRedemption.deleteMany({ where: { bookingId: b.id } });
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: 'cancelled',
          actorType: 'customer',
          actorId: userId,
          ...(body.reason && { data: { reason: body.reason.code } }),
        },
      });
      await this.audit.write(
        {
          actor: customerActor(userId),
          action: 'booking.cancelled',
          category: 'booking',
          resource: { type: 'booking', id: b.id, name: id },
          outcome: 'success',
          source: 'customer_app',
          ...(body.reason && { reason: body.reason.code }),
          client,
          related: { bookingId: b.id, customerId: userId },
        },
        tx,
      );
    });
    return { ok: true as const };
  }

  /** "Try again" after no driver was found: a new search at the same price. */
  async retry(userId: string, id: string) {
    await this.settle(userId);
    const b = await this.own(userId, id);
    const { count } = await this.prisma.booking.updateMany({
      where: { id: b.id, status: 'no_driver_found', pickupAt: null },
      data: { status: 'requested', searchStartedAt: new Date() },
    });
    if (count === 0) throw apiError(409, 'WRONG_STATE');
    await this.prisma.bookingEvent.create({
      data: { bookingId: b.id, kind: 'search_started', actorType: 'customer', actorId: userId },
    });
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
    await this.settle(userId);
    const b = await this.own(userId, id);
    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.booking.updateMany({
        where: { id: b.id, status: 'requested', pickupAt: { not: null } },
        data: { pickupAt },
      });
      if (count === 0) throw apiError(409, 'WRONG_STATE');
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: 'rescheduled',
          actorType: 'customer',
          actorId: userId,
          data: { from: b.pickupAt?.toISOString() ?? null, to: pickupAt.toISOString() },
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
          related: { bookingId: b.id, customerId: userId },
        },
        tx,
      );
      return tx.booking.findUniqueOrThrow({ where: { id: b.id }, include: { stops: true } });
    });
    return this.summaryOf(updated);
  }

  /**
   * The Trips tab. Active: bookings for later that are still on (live trips come with
   * step 4). Past: cancelled bookings, newest first (finished trips come with step 4).
   */
  async trips(userId: string, scope: 'active' | 'past') {
    await this.settle(userId);
    const rows = await this.prisma.booking.findMany({
      where:
        scope === 'active'
          ? { customerId: userId, status: 'requested', pickupAt: { not: null } }
          : { customerId: userId, status: { in: CANCELLED } },
      orderBy: scope === 'active' ? { pickupAt: 'asc' } : { createdAt: 'desc' },
      include: { stops: { orderBy: { seq: 'asc' } }, truckType: true },
      take: 100,
    });
    return rows.map((b) => {
      const { pickup, dropoff } = this.ends(b.stops);
      return {
        id: tripNumber(b.number),
        listStatus: scope === 'active' ? ('scheduled' as const) : ('cancelled' as const),
        pickup: placeOut(pickup),
        dropoff: placeOut(dropoff),
        truckName: b.truckType.name,
        truckImage: b.truckType.art ?? '',
        // Cancelling before a driver set off is free.
        total: scope === 'active' ? toCedis(b.totalP) : 0,
        date: (scope === 'active' ? b.pickupAt! : b.createdAt).toISOString(),
      };
    });
  }

  // ——— Admin ———

  async adminList(q: AdminBookingsQuery) {
    await this.settle();
    const where: Prisma.BookingWhereInput = {
      createdAt: { gte: periodStart(q.period) },
      ...adminStatusWhere(q.status),
      ...(q.money === 'waiting' && { id: { in: [] } }), // money changes come with step 4
      ...searchWhere(q.q),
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
    await this.settle();
    const b = await this.prisma.booking.findUnique({
      where: { number: numberOf(id) },
      include: {
        stops: { orderBy: { seq: 'asc' } },
        truckType: true,
        customer: { include: { customer: true } },
        events: { orderBy: { at: 'asc' } },
      },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    const { pickup, dropoff } = this.ends(b.stops);
    // Promos are paid by TON X: the driver's share is worked out on the fare before the
    // promo, and the discount comes off what the driver owes (D-050, for the owner).
    const feeP = Math.round((b.subtotalP * b.feeBasisPoints) / 10_000);
    const waiting = adminStatus(b) === 'no_driver';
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
      money: {
        fare: toCedis(b.subtotalP),
        cashToCollect: toCedis(b.totalP),
        feePct: b.feeBasisPoints / 100,
        feeDriverOwes: toCedis(feeP - b.discountP),
        driverKeeps: toCedis(b.subtotalP - feeP),
        adjustments: [],
      },
      events: b.events.map((e) => ({
        at: e.at.toISOString(),
        text: eventWords(e.kind, e.data, b.pickupAt),
      })),
      route: b.stops.map((s) => ({ lat: s.lat, lng: s.lng })),
      ...(waiting && { waitingSince: b.searchStartedAt.toISOString() }),
      ...(b.pickupAt && { pickupAt: b.pickupAt.toISOString() }),
      ...(b.note && { note: b.note }),
    };
  }

  // ——— Shared ———

  /**
   * Ends searches that found nobody (no dispatch yet): a booking for now after
   * SEARCH_SECONDS, a later one when its time has passed. Run before reading bookings.
   */
  async settle(customerId?: string) {
    const ended = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE bookings SET status = 'no_driver_found', updated_at = now()
      WHERE status = 'requested'
        AND ((pickup_at IS NULL AND search_started_at < now() - make_interval(secs => ${SEARCH_SECONDS}))
          OR (pickup_at IS NOT NULL AND pickup_at < now()))
        ${customerId ? Prisma.sql`AND customer_id = ${customerId}::uuid` : Prisma.empty}
      RETURNING id`;
    if (ended.length)
      await this.prisma.bookingEvent.createMany({
        data: ended.map((b) => ({
          bookingId: b.id,
          kind: 'no_driver_found' as const,
          actorType: 'system' as const,
        })),
      });
  }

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
      include: { stops: { orderBy: { seq: 'asc' } } },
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
      ...(CANCELLED.includes(b.status) && { cancelled: true }),
    };
  }

  private customerStatus(b: Booking) {
    if (CANCELLED.includes(b.status)) return 'cancelled' as const;
    if (b.status === 'no_driver_found') return 'no_driver' as const;
    if (b.status === 'requested' || b.status === 'offered')
      return b.pickupAt ? ('scheduled' as const) : ('searching' as const);
    return 'driver_found' as const;
  }

  private progress(b: Booking) {
    if (b.status !== 'requested' || b.pickupAt) return 1;
    const share = (Date.now() - b.searchStartedAt.getTime()) / (SEARCH_SECONDS * 1000);
    return Math.round(Math.min(0.95, Math.max(0.08, share)) * 100) / 100;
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

/** The dashboard's status words (ABookings). */
function adminStatus(b: Booking) {
  switch (b.status) {
    case 'requested':
      return b.pickupAt ? ('scheduled' as const) : ('no_driver' as const);
    case 'offered':
    case 'no_driver_found':
      return 'no_driver' as const;
    case 'accepted':
      return 'to_pickup' as const;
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

function adminStatusWhere(f: AdminBookingsQuery['status']): Prisma.BookingWhereInput {
  switch (f) {
    case 'all':
      return {};
    case 'no_driver':
      return {
        OR: [
          { status: 'requested', pickupAt: null },
          { status: { in: ['offered', 'no_driver_found'] } },
        ],
      };
    case 'scheduled':
      return { status: 'requested', pickupAt: { not: null } };
    case 'to_pickup':
      return { status: { in: ['accepted', 'arrived_pickup'] } };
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

/** Trip number ("TX-20501", "20501") or the customer's name. Plates come with dispatch. */
function searchWhere(q: string): Prisma.BookingWhereInput {
  if (!q) return {};
  const n = /^(?:TX-?)?(\d{1,9})$/i.exec(q);
  if (n) return { number: Number(n[1]) };
  return { customer: { customer: { fullName: { contains: q, mode: 'insensitive' } } } };
}

function eventWords(kind: string, data: Prisma.JsonValue, pickupAt: Date | null) {
  const d = (data ?? {}) as Record<string, string | null>;
  const at = (iso?: string | null) =>
    iso
      ? new Date(iso).toLocaleString('en-GB', {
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
      return pickupAt ? 'Booked for later by the customer' : 'Booked by the customer';
    case 'search_started':
      return 'Looking for a driver again';
    case 'no_driver_found':
      return 'No driver found';
    case 'rescheduled':
      return `Pickup time changed to ${at(d.to)}`;
    case 'cancelled':
      return 'Cancelled by the customer';
    default:
      return kind;
  }
}
