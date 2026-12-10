import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { tripNumber, numberOf } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Booking, BookingStop, TruckCategory } from '../generated/prisma/client.js';
import type { LatLng } from '../maps/geo.js';
import { PlacesProvider } from '../maps/places.js';
import { toCedis } from '../pricing/money.js';
import {
  DispatchService,
  GOODS_NAME,
  WEIGHT_NAME,
  WITH_DRIVER,
  type Nearby,
} from './dispatch.service.js';
import {
  FRESH_SECONDS,
  LATER_CURRENT_MINUTES,
  LATER_SEARCH_MINUTES,
  minutesFor,
  nextMonday,
  roadKm,
} from './rules.js';

type FullBooking = Booking & { stops: BookingStop[] };

const GOODS_WORDS: Record<string, string> = {
  spare_parts: 'Spare parts',
  furniture: 'Furniture',
  food: 'Food',
  building: 'Building materials',
  vehicle: 'A vehicle',
  container: 'A container',
};
const WEIGHT_WORDS: Record<string, string> = {
  under_1t: 'under 1 tonne',
  one_to_5t: '1 to 5 tonnes',
  over_5t: 'over 5 tonnes',
};

const firstName = (full?: string | null) => (full ?? '').trim().split(/\s+/)[0] || 'Customer';
const initials = (full?: string | null) =>
  (full ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('') || 'TX';
const sorted = (stops: BookingStop[]) => [...stops].sort((a, b) => a.seq - b.seq);
const coordOf = (s: { lat: number; lng: number }) => ({ latitude: s.lat, longitude: s.lng });
const drivePlace = (s: BookingStop) => ({
  title: s.title,
  subtitle: s.subtitle,
  coord: coordOf(s),
  ...(s.note && { note: s.note }),
});
const customerPlace = (s: BookingStop) => ({
  id: s.id,
  title: s.title,
  subtitle: s.subtitle,
  ...(s.area && { area: s.area }),
  coord: coordOf(s),
  ...(s.note && { note: s.note }),
});
const loadWords = (b: Booking) => `${GOODS_WORDS[b.goodsKind]}, ${WEIGHT_WORDS[b.weight]}`;
/** What the driver owes us and keeps (D-050: promos are paid by TON X). */
const moneyOf = (b: Booking) => {
  const feeP = Math.round((b.subtotalP * b.feeBasisPoints) / 10_000);
  return {
    cash: toCedis(b.totalP),
    fee: toCedis(feeP - b.discountP),
    keep: toCedis(b.subtotalP - feeP),
  };
};

/**
 * What the apps and the dashboard see of dispatch (D-051): the driver's offer and trip,
 * the customer's trip on the way to the pickup, loads booked ahead, nearby trucks and
 * the live map. Routes are straight lines until the maps provider gives road shapes.
 */
@Injectable()
export class DispatchViews {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly places: PlacesProvider,
  ) {}

  // ——— Driver ———

  /** DRequest: the load, the money and how far, without the customer's phone or PIN. */
  async offer(driverId: string) {
    const o = await this.dispatch.currentOffer(driverId);
    if (!o) return null;
    const b = await this.prisma.booking.findUniqueOrThrow({
      where: { id: o.bookingId },
      include: { stops: true, truckType: true, customer: { include: { customer: true } } },
    });
    const s = sorted(b.stops);
    const toPickupKm = o.distanceM / 1000;
    return {
      id: o.id,
      expiresAt: o.expiresAt.toISOString(),
      // Phone clocks are often off: the app counts down from this, not from expiresAt.
      expiresInSec: Math.max(0, Math.round((o.expiresAt.getTime() - Date.now()) / 1000)),
      cash: moneyOf(b).cash,
      keep: moneyOf(b).keep,
      pickup: drivePlace(s[0]),
      dropoff: drivePlace(s[s.length - 1]),
      toPickupKm: Math.round(toPickupKm * 10) / 10,
      toPickupMin: minutesFor(toPickupKm),
      tripKm: Math.round(b.distanceM / 1000),
      tripMin: Math.round(b.durationS / 60),
      load: loadWords(b),
      helpers: b.helpers,
      // Ratings come with step 4; 0 means a customer with no ratings yet.
      customer: { firstName: firstName(b.customer.customer?.fullName), rating: 0 },
      truckImage: b.truckType.art ?? '',
    };
  }

  /** DToPickup and on: the driver's current trip, or null. */
  async driverTrip(driverId: string) {
    const current = await this.dispatch.currentTrip(this.prisma, driverId);
    if (!current) return null;
    const b = await this.prisma.booking.findUniqueOrThrow({
      where: { id: current.id },
      include: {
        stops: true,
        truckType: true,
        customer: { include: { customer: true } },
        driver: { include: { presence: true } },
      },
    });
    const s = sorted(b.stops);
    const pickup = s[0];
    const dropoff = s[s.length - 1];
    const p = b.driver?.presence;
    const here =
      p?.lat != null && p.lng != null ? { latitude: p.lat, longitude: p.lng } : coordOf(pickup);
    const leftKm = roadKm(here, coordOf(pickup));
    const name = b.customer.customer?.fullName ?? 'Customer';
    const person = {
      name,
      firstName: firstName(name),
      initials: initials(name),
      phone: b.customer.phone ?? '',
    };
    const m = moneyOf(b);
    return {
      id: tripNumber(b.number),
      // Arriving, loading and the rest of the trip come with step 4.
      status: 'to_pickup' as const,
      customer: { ...person, rating: 0 },
      receiver: person,
      pickup: drivePlace(pickup),
      dropoff: drivePlace(dropoff),
      load: loadWords(b),
      helpers: b.helpers,
      price: {
        baseFare: toCedis(b.baseFareP),
        distanceKm: Math.round(b.distanceM / 1000),
        distanceFare: toCedis(b.distanceFareP),
        helpersFare: toCedis(b.helpersFareP),
        total: m.cash,
        fee: m.fee,
        keep: m.keep,
      },
      position: { coord: here, heading: p?.heading ?? 0 },
      route: [here, coordOf(pickup)],
      remaining: [here, coordOf(pickup)],
      etaMin: minutesFor(leftKm),
      remainingKm: Math.round(leftKm * 10) / 10,
      nav: { instruction: `Drive to ${pickup.title}`, road: pickup.subtitle },
      feeDueOn: nextMonday(new Date()),
      tripKm: Math.round(b.distanceM / 1000),
      tripMin: Math.round(b.durationS / 60),
      truckImage: b.truckType.art ?? '',
    };
  }

  /**
   * DTripsAhead: loads booked for later that this driver's truck can take and nobody has
   * taken yet (until 30 minutes before pickup, when they are offered like loads for now),
   * plus the ones this driver took.
   */
  async laterLoads(driverId: string) {
    const d = await this.prisma.driverProfile.findUnique({
      where: { userId: driverId },
      include: { vehicle: true },
    });
    if (!d?.vehicle || d.approval !== 'approved') return [];
    const now = new Date();
    const rows = await this.prisma.booking.findMany({
      where: {
        truckTypeId: d.vehicle.truckTypeId,
        pickupAt: { gt: new Date(now.getTime() + LATER_SEARCH_MINUTES * 60_000) },
        OR: [
          { status: 'requested', searchEndsAt: null },
          { status: 'accepted', driverId },
        ],
      },
      include: { stops: true },
      orderBy: { pickupAt: 'asc' },
      take: 50,
    });
    const out = [];
    for (const b of rows) {
      const mine = b.driverId === driverId;
      // Spec §18: only loads this truck and driver can take.
      if (!mine && (await this.dispatch.whyNotVehicle(this.prisma, b, d.vehicle.id))) continue;
      const s = sorted(b.stops);
      out.push({
        id: tripNumber(b.number),
        startsAt: b.pickupAt!.toISOString(),
        pickup: { title: s[0].title, subtitle: s[0].subtitle },
        dropoff: { title: s[s.length - 1].title, subtitle: s[s.length - 1].subtitle },
        keep: moneyOf(b).keep,
        mine,
      });
    }
    return out;
  }

  // ——— Customer ———

  /** COnWay and the live trip: the driver, truck, PIN and where the truck is. */
  async customerTrip(userId: string, id: string) {
    const b = await this.prisma.booking.findFirst({
      where: { number: numberOf(id), customerId: userId },
      include: {
        stops: true,
        truckType: true,
        vehicle: true,
        promo: true,
        driver: { include: { presence: true, user: { select: { phone: true } } } },
        events: { where: { kind: 'driver_cancelled' }, orderBy: { at: 'desc' }, take: 1 },
      },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    const driverGone = b.events[0];
    const status = customerTripStatus(b, Boolean(driverGone));
    if (!status) throw apiError(404, 'NOT_FOUND');
    const rules = await this.prisma.pricingRules.findUnique({ where: { id: 1 } });
    const s = sorted(b.stops);
    const pickup = s[0];
    const dropoff = s[s.length - 1];
    const p = b.driver?.presence;
    const truckAt =
      p?.lat != null && p.lng != null ? { latitude: p.lat, longitude: p.lng } : coordOf(pickup);
    const leftKm = roadKm(truckAt, coordOf(pickup));
    const near = await this.places.reverse(truckAt);
    const nearArea = near ? (near.area ?? near.title) : '';
    const stale =
      p?.receivedAt && p.receivedAt < new Date(Date.now() - FRESH_SECONDS * 1000)
        ? p.receivedAt
        : null;
    const completed = b.driverId
      ? await this.prisma.booking.count({ where: { driverId: b.driverId, status: 'completed' } })
      : 0;
    const name = b.driver?.fullName ?? 'Your driver';
    return {
      id: tripNumber(b.number),
      status,
      driver: {
        id: b.driverId ?? '',
        name,
        firstName: firstName(name),
        initials: initials(name),
        // Ratings come with step 4; 0 means no ratings yet.
        rating: 0,
        tripCount: completed,
        phone: b.driver?.user.phone ?? '',
        // What TON X checked before approving the driver (D-045).
        checks: b.driver
          ? ['Ghana Card checked', 'Driving licence checked', 'Truck papers checked']
          : [],
      },
      vehicle: {
        truckTypeId: b.truckTypeId,
        name: b.truckType.name,
        plate: b.vehicle?.plate ?? '',
        image: b.truckType.art ?? '',
      },
      pickup: customerPlace(pickup),
      dropoff: customerPlace(dropoff),
      stops: s.slice(1, -1).map(customerPlace),
      pin: this.dispatch.pinOf(b),
      truck: {
        coord: truckAt,
        heading: p?.heading ?? 0,
        updatedAt: (p?.receivedAt ?? b.acceptedAt ?? b.updatedAt).toISOString(),
      },
      driverStartArea: nearArea,
      route: [truckAt, coordOf(pickup)],
      remaining: [truckAt, coordOf(pickup)],
      etaMin: minutesFor(leftKm),
      remainingKm: Math.round(leftKm * 10) / 10,
      distanceKm: Math.round(b.distanceM / 1000),
      durationMin: Math.round(b.durationS / 60),
      ...(stale &&
        status === 'to_pickup' && {
          signalLost: { since: stale.toISOString(), nearArea },
        }),
      ...(driverGone &&
        status === 'driver_cancelled' && {
          driverCancelReason: reasonWords((driverGone.data as { reason?: string } | null)?.reason),
        }),
      freeLoadingMin: rules?.freeLoadingMin ?? 30,
      waitingPerMin: toCedis(rules?.waitingPerMinP ?? 100),
      lateCancelFee: toCedis(rules?.lateCancelP ?? 4000),
      price: {
        total: toCedis(b.totalP),
        baseFare: toCedis(b.baseFareP),
        distanceFare: toCedis(b.distanceFareP),
        helpersFare: toCedis(b.helpersFareP),
        helpers: b.helpers,
        discount: toCedis(b.discountP),
        ...(b.promo && { promoCode: b.promo.code }),
        waitingFee: 0,
      },
      loadingPhotos: [],
      // The public tracking page comes later (D-009).
      shareUrl: '',
      createdAt: b.createdAt.toISOString(),
      goods: { kind: GOODS_NAME[b.goodsKind], weight: WEIGHT_NAME[b.weight], helpers: b.helpers },
      ...(b.cancelledAt && { cancelled: { at: b.cancelledAt.toISOString(), fee: 0 } }),
    };
  }

  /** CHome: free trucks near the customer. Positions are blurred and ids change each time. */
  async nearbyTrucks(at: LatLng) {
    const rows = await this.prisma.$queryRaw<
      {
        lat: number;
        lng: number;
        heading: number | null;
        typeId: string;
        category: TruckCategory;
      }[]
    >`
      SELECT p.lat, p.lng, p.heading, v.truck_type_id AS "typeId", t.category::text AS category
      FROM driver_presence p
      JOIN driver_profiles d ON d.user_id = p.driver_id
      JOIN vehicles v ON v.id = d.vehicle_id
      JOIN truck_types t ON t.id = v.truck_type_id
      WHERE p.online AND t.hidden = false AND v.retired_at IS NULL
        AND p.received_at > now() - make_interval(secs => ${FRESH_SECONDS})
        AND ST_DWithin(p.location,
          ST_SetSRID(ST_MakePoint(${at.longitude}, ${at.latitude}), 4326)::geography, 10000)
        AND NOT EXISTS (SELECT 1 FROM bookings x WHERE x.driver_id = p.driver_id
          AND x.status IN ('accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff', 'delivered')
          AND (x.pickup_at IS NULL OR x.pickup_at < now() + make_interval(mins => ${LATER_CURRENT_MINUTES})))
      LIMIT 20`;
    // About 100 m of blur: customers see that trucks are near, not where a driver is.
    const blur = (x: number) => Math.round(x * 1000) / 1000;
    return rows.map((r) => {
      const coord = { latitude: blur(r.lat), longitude: blur(r.lng) };
      return {
        id: randomUUID(),
        truckTypeId: r.typeId,
        categoryId: r.category,
        coord,
        heading: (Math.round((r.heading ?? 0) / 15) * 15) % 360,
        etaMin: minutesFor(roadKm(at, coord)),
      };
    });
  }

  // ——— Staff ———

  /** ADispatch "Closest free drivers". */
  async candidates(id: string) {
    const { booking, list } = await this.dispatch.candidates(id);
    if (list.length === 0) return [];
    const drivers = await this.prisma.driverProfile.findMany({
      where: { userId: { in: list.map((c) => c.driverId) } },
      include: { vehicle: { include: { truckType: true } } },
    });
    const scores = await this.acceptRates(list);
    return list.map((c: Nearby) => {
      const d = drivers.find((x) => x.userId === c.driverId);
      const km = Math.max(1, Math.round((c.metres / 1000) * 1.18));
      return {
        driverId: c.driverId,
        name: d?.fullName ?? 'Driver',
        truck: d?.vehicle?.truckType.name ?? booking.truckTypeId,
        km,
        minutes: minutesFor(km),
        score: scores.get(c.driverId) ?? 100,
      };
    });
  }

  /** Share of offers accepted in the last 30 days (100 for a driver never asked). */
  private async acceptRates(list: Nearby[]) {
    const rows = await this.prisma.bookingOffer.groupBy({
      by: ['driverId', 'status'],
      where: {
        driverId: { in: list.map((c) => c.driverId) },
        sentAt: { gt: new Date(Date.now() - 30 * 86_400_000) },
        status: { in: ['accepted', 'declined', 'expired'] },
      },
      _count: true,
    });
    const out = new Map<string, number>();
    for (const c of list) {
      const mine = rows.filter((r) => r.driverId === c.driverId);
      const all = mine.reduce((n, r) => n + r._count, 0);
      const yes = mine.find((r) => r.status === 'accepted')?._count ?? 0;
      if (all) out.set(c.driverId, Math.round((yes / all) * 100));
    }
    return out;
  }

  /** ALive: every truck online or on a trip, with the server's check of its position. */
  async liveTrucks() {
    const now = new Date();
    const presences = await this.prisma.driverPresence.findMany({
      where: { online: true },
      include: {
        driver: {
          include: {
            user: { select: { phone: true } },
            vehicle: { include: { truckType: true } },
          },
        },
      },
    });
    const trips = await this.prisma.booking.findMany({
      where: {
        driverId: { in: presences.map((p) => p.driverId) },
        status: { in: [...WITH_DRIVER] },
        OR: [
          { pickupAt: null },
          { pickupAt: { lte: new Date(now.getTime() + LATER_CURRENT_MINUTES * 60_000) } },
        ],
      },
      include: { stops: true },
    });
    const trucks = [];
    for (const p of presences) {
      const v = p.driver.vehicle;
      if (!v || p.lat == null || p.lng == null) continue;
      const at = { latitude: p.lat, longitude: p.lng };
      const trip = trips.find((t) => t.driverId === p.driverId);
      const place = await this.places.reverse(at);
      const stale = !p.receivedAt || p.receivedAt < new Date(now.getTime() - FRESH_SECONDS * 1000);
      const jump =
        p.lastRefusedWhy === 'jump' &&
        p.lastRefusedAt &&
        p.lastRefusedAt > new Date(now.getTime() - 10 * 60_000);
      trucks.push({
        id: v.id,
        plate: v.plate,
        type: v.truckType.name,
        ...(v.truckType.art && { art: v.truckType.art }),
        category: v.truckType.category,
        status: trip ? ('to_pickup' as const) : ('free' as const),
        driver: {
          id: p.driverId,
          name: p.driver.fullName ?? 'Driver',
          phone: p.driver.user.phone ?? '',
        },
        position: { lat: p.lat, lng: p.lng },
        heading: p.heading ?? 0,
        lastSignalAt: (p.receivedAt ?? p.updatedAt).toISOString(),
        place: place ? (place.area ?? place.title) : '',
        positionCheck: stale ? ('stale' as const) : jump ? ('jump' as const) : ('ok' as const),
        ...(trip && { trip: liveTrip(trip, at) }),
      });
    }
    return { trucks, at: now.toISOString() };
  }
}

function liveTrip(t: FullBooking, at: LatLng) {
  const s = sorted(t.stops);
  const pickup = s[0];
  const km = roadKm(at, coordOf(pickup));
  return {
    id: tripNumber(t.number),
    from: pickup.area ?? pickup.title,
    to: s[s.length - 1].area ?? s[s.length - 1].title,
    minutesLeft: minutesFor(km),
    kmLeft: Math.round(km * 10) / 10,
    stage: 'to_pickup' as const,
  };
}

/** The customer's trip status, or null while the booking has no driver yet. */
function customerTripStatus(b: Booking, driverCancelled: boolean) {
  switch (b.status) {
    case 'accepted':
      return 'to_pickup' as const;
    case 'arrived_pickup':
      return 'at_pickup' as const;
    case 'in_transit':
      return 'in_transit' as const;
    case 'arrived_dropoff':
      return 'at_dropoff' as const;
    case 'delivered':
      return 'delivered' as const;
    case 'completed':
      return 'paid' as const;
    case 'cancelled_by_customer':
      return b.acceptedAt ? ('cancelled' as const) : null;
    case 'requested':
    case 'offered':
    case 'no_driver_found':
      // The driver cancelled and we are looking for another at the same price (EDriverGone).
      return driverCancelled ? ('driver_cancelled' as const) : null;
    default:
      return null;
  }
}

/** DCancel reasons (driver app) in the customer's words (EDriverGone). */
function reasonWords(code?: string) {
  switch (code) {
    case 'truck_problem':
      return 'The truck has a problem';
    case 'customer_unreachable':
      return 'The driver could not reach you';
    case 'road_blocked':
      return 'The road to the pickup is blocked';
    case 'no_fuel':
      return 'The truck needs fuel';
    default:
      return 'The driver could not do this trip';
  }
}
