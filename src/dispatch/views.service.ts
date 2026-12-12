import { FORMER_DRIVER } from '../accounts/views.js';
import { blockedAmong } from '../complaints/blocked.js';
import { monthOf } from '../complaints/complaints.rules.js';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { tripNumber, numberOf } from '../bookings/trip-number.js';
import { discountsLabel } from '../adjustments/adjustment.rules.js';
import { apiError } from '../common/api-error.js';
import { PrismaService } from '../database/prisma.service.js';
import { loadPhotoLinks } from '../trips/load-photos.service.js';
import type {
  Booking,
  BookingStatus,
  BookingStop,
  RatingDirection,
  TruckCategory,
} from '../generated/prisma/client.js';
import type { LatLng } from '../maps/geo.js';
import { PlacesProvider } from '../maps/places.js';
import { OfferRoads } from '../maps/offer-road.js';
import { RoadLines, minutesLeft, type LegLines } from '../maps/road-lines.js';
import { toCedis } from '../pricing/money.js';
import { acceptedShares } from '../money/driver-figures.js';
import { dueOnFor, mondayOf, ymd } from '../money/ledger.rules.js';
import { COUNTED_RATING } from '../money/score.rules.js';
import { LateFeesService } from '../money/late-fees.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { StorageService } from '../storage/storage.service.js';
import { loadingClock } from '../trips/loading.js';
import {
  DispatchService,
  GOODS_NAME,
  WEIGHT_NAME,
  WITH_DRIVER,
  finishingOf,
  type Nearby,
} from './dispatch.service.js';
import {
  ANSWER_GRACE_SECONDS,
  FRESH_SECONDS,
  LATER_CURRENT_MINUTES,
  LATER_SEARCH_MINUTES,
  OFFLOAD_MINUTES,
  minutesFor,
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
/**
 * What the driver collects, owes us and keeps (D-050: promos are paid by TON X). The
 * waiting fee is the driver's: no TON X fee on it (D-053). A late cancel fee from the
 * customer's earlier trip (D-096) is collected for TON X: in the cash and the fee, never
 * in what the driver keeps. `pendingP` is that fee before the trip starts and takes it.
 */
const moneyOf = (b: Booking, pendingP = 0) => {
  const feeP = Math.round((b.subtotalP * b.feeBasisPoints) / 10_000);
  return {
    cash: toCedis(b.totalP + pendingP),
    fee: toCedis(feeP - b.discountP + b.lateFeeP + pendingP),
    keep: toCedis(b.subtotalP - feeP + b.waitingFeeP),
    lateFee: toCedis(b.lateFeeP + pendingP),
  };
};
/** Before the trip starts (PIN entered), a late cancel fee still waits on the account. */
const BEFORE_START = new Set<string>(['requested', 'offered', 'accepted', 'arrived_pickup']);
const person = (name: string, phone: string) => ({
  name,
  firstName: firstName(name),
  initials: initials(name),
  phone,
});
const LOADING_LABEL = {
  loading_on_truck: 'Goods on the truck',
  loading_tied_down: 'Load tied down',
};
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * What the apps and the dashboard see of dispatch (D-051): the driver's offer and trip,
 * the customer's trip on the way to the pickup, loads booked ahead, nearby trucks and
 * the live map. Routes are straight segments; with Google the trip views add the road line
 * (`routePolyline`, `remainingPolyline`, D-076).
 */
@Injectable()
export class DispatchViews {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly places: PlacesProvider,
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
    private readonly roads: RoadLines,
    private readonly offerRoads: OfferRoads,
    private readonly lateFees: LateFeesService,
  ) {}

  /**
   * D-096: the late cancel fee waiting on the customer's account that this trip will
   * collect when it starts; 0 once started (then it is in `lateFeeP`) or closed.
   */
  private async pendingFor(b: Booking) {
    if (b.loadedAt || !BEFORE_START.has(b.status)) return 0;
    return this.lateFees.pendingP(b.customerId);
  }

  /**
   * The road lines of the leg a trip screen shows (D-076), or null (estimate provider, no
   * driver, or the provider did not answer).
   */
  private roadLines(b: FullBooking, stage: 'to_pickup' | 'in_transit', truck: LatLng | null) {
    return this.roads.forTrip(b, stage, truck);
  }

  /**
   * Average stars a person was given, one decimal; 0 when nobody rated them yet. Reviews a
   * moderator hid leave it (D-060), as on the driver's score.
   */
  async ratingOf(userId: string | null, direction: RatingDirection) {
    if (!userId) return 0;
    const r = await this.prisma.rating.aggregate({
      where: { revieweeId: userId, direction, ...COUNTED_RATING },
      _avg: { stars: true },
    });
    return r._avg.stars ? round1(r._avg.stars) : 0;
  }

  /**
   * The driver's newest written review that customers may see (D-018, D-060): shown ones
   * only, never held or hidden. `by` is the customer's first name.
   */
  private async shownReview(driverId: string | null) {
    if (!driverId) return undefined;
    const r = await this.prisma.rating.findFirst({
      where: {
        revieweeId: driverId,
        direction: 'customer_to_driver',
        review: 'published',
        comment: { not: '' },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!r) return undefined;
    const by = await this.prisma.customerProfile.findUnique({
      where: { userId: r.reviewerId },
      select: { fullName: true },
    });
    return {
      id: r.id,
      text: r.comment,
      by: firstName(by?.fullName),
      month: monthOf(r.createdAt),
    };
  }

  private async rules() {
    const r = await this.prisma.pricingRules.findUnique({ where: { id: 1 } });
    return {
      freeLoadingMin: r?.freeLoadingMin ?? 30,
      waitingPerMinP: r?.waitingPerMinP ?? 100,
      lateCancelP: r?.lateCancelP ?? 4000,
    };
  }

  /** When the server first saw the truck at the pickup (the waiting clock starts then). */
  private async seenArrived(bookingId: string) {
    const e = await this.prisma.bookingEvent.findFirst({
      where: { bookingId, kind: 'arrived_pickup' },
      orderBy: { receivedAt: 'asc' },
      select: { receivedAt: true },
    });
    return e?.receivedAt ?? null;
  }

  // ——— Driver ———

  /**
   * DRequest: the load, the money and how far, without the customer's phone or PIN. How far
   * to the pickup is by road with Google (D-079: asked once when the offer was made, kept
   * for the offer's life, with the road line); otherwise, or when Google does not answer in
   * time, the estimate (straight line × 1.18 at city speed).
   */
  async offer(driverId: string) {
    const o = await this.dispatch.currentOffer(driverId);
    if (!o) return null;
    const b = await this.prisma.booking.findUniqueOrThrow({
      where: { id: o.bookingId },
      include: { stops: true, truckType: true, customer: { include: { customer: true } } },
    });
    const s = sorted(b.stops);
    const m = moneyOf(b, await this.pendingFor(b));
    const road = await this.offerRoad(o, driverId, s[0]);
    const onTrip = await this.dispatch.currentTrip(this.prisma, driverId);
    const toPickupKm = road ? road.distanceM / 1000 : o.distanceM / 1000;
    return {
      id: o.id,
      expiresAt: o.expiresAt.toISOString(),
      // Phone clocks are often off: the app counts down from this, not from expiresAt.
      expiresInSec: Math.max(0, Math.round((o.expiresAt.getTime() - Date.now()) / 1000)),
      cash: m.cash,
      keep: m.keep,
      ...(m.lateFee > 0 && { lateFee: m.lateFee }),
      pickup: drivePlace(s[0]),
      dropoff: drivePlace(s[s.length - 1]),
      toPickupKm: Math.round(toPickupKm * 10) / 10,
      toPickupMin: road ? Math.max(1, Math.round(road.durationS / 60)) : minutesFor(toPickupKm),
      ...(road && { toPickupPolyline: road.polyline }),
      tripKm: Math.round(b.distanceM / 1000),
      tripMin: Math.round(b.durationS / 60),
      load: loadWords(b),
      loadPhotos: await loadPhotoLinks(this.prisma, this.storage, b.id),
      helpers: b.helpers,
      customer: {
        firstName: firstName(b.customer.customer?.fullName),
        rating: await this.ratingOf(b.customerId, 'driver_to_customer'),
      },
      truckImage: b.truckType.art ?? '',
      ...(onTrip && { afterTrip: true }),
    };
  }

  /**
   * The road from the truck to the pickup for an offer (D-079), or null. Usually kept since
   * the offer was made; if not, asked now from where the truck is.
   */
  private async offerRoad(
    o: { id: string; expiresAt: Date },
    driverId: string,
    pickup: BookingStop,
  ) {
    if (!this.offerRoads.enabled) return null;
    const p = await this.prisma.driverPresence.findUnique({
      where: { driverId },
      select: { lat: true, lng: true },
    });
    if (p?.lat == null || p.lng == null) return null;
    return this.offerRoads.forOffer({
      offerId: o.id,
      from: { latitude: p.lat, longitude: p.lng },
      to: coordOf(pickup),
      keepS: (o.expiresAt.getTime() - Date.now()) / 1000 + ANSWER_GRACE_SECONDS + 60,
    });
  }

  /** DToPickup … DTripDone: the trip on the driver's phone, or null. */
  async driverTrip(driverId: string) {
    const current = await this.dispatch.driverTripRow(this.prisma, driverId);
    if (!current) return null;
    const b = await this.prisma.booking.findUniqueOrThrow({
      where: { id: current.id },
      include: {
        stops: true,
        truckType: true,
        customer: { include: { customer: true } },
        driver: { select: { driver: { include: { presence: true } } } },
        ratings: { where: { direction: 'driver_to_customer' }, select: { id: true } },
      },
    });
    const status = driverTripStatus(b.status);
    const s = sorted(b.stops);
    const pickup = coordOf(s[0]);
    const dropoff = coordOf(s[s.length - 1]);
    const leg = legOf(
      status === 'to_pickup'
        ? 'to_pickup'
        : status === 'in_transit'
          ? 'in_transit'
          : status === 'at_pickup'
            ? 'at_pickup'
            : 'at_dropoff',
      pickup,
      dropoff,
      s.slice(1, -1).map(coordOf),
    );
    const p = b.driver?.driver?.presence;
    const known = p?.lat != null && p.lng != null ? { latitude: p.lat, longitude: p.lng } : null;
    const here = known ?? leg.rest;
    const moving = status === 'to_pickup' || status === 'in_transit';
    const lines = moving ? await this.roadLines(b, status, known) : null;
    const leftKm = lines ? lines.remainingM / 1000 : moving ? roadKm(here, leg.target) : 0;
    const name = b.customer.customer?.fullName ?? 'Customer';
    const customer = person(name, b.customer.phone ?? '');
    const m = moneyOf(b, await this.pendingFor(b));
    const rules = await this.rules();
    const clock = loadingClock(b, await this.seenArrived(b.id), rules);
    const target = status === 'to_pickup' ? s[0] : s[s.length - 1];
    const next = await this.nextLoadView(driverId, b, known);
    return {
      id: tripNumber(b.number),
      status,
      customer: {
        ...customer,
        rating: await this.ratingOf(b.customerId, 'driver_to_customer'),
        // "Drivers see this photo when they come to you" (D-107).
        ...(b.customer.customer?.photoKey && {
          photoUrl: await this.storage.link(b.customer.customer.photoKey),
        }),
      },
      // Someone else receives the goods when the customer shared the trip (CShare).
      receiver: b.receiverName ? person(b.receiverName, b.receiverPhone ?? '') : customer,
      pickup: drivePlace(s[0]),
      dropoff: drivePlace(s[s.length - 1]),
      load: loadWords(b),
      loadPhotos: await loadPhotoLinks(this.prisma, this.storage, b.id),
      helpers: b.helpers,
      price: {
        baseFare: toCedis(b.baseFareP),
        distanceKm: Math.round(b.distanceM / 1000),
        distanceFare: toCedis(b.distanceFareP),
        helpersFare: toCedis(b.helpersFareP),
        total: m.cash,
        fee: m.fee,
        keep: m.keep,
        ...(m.lateFee > 0 && { lateFee: m.lateFee }),
      },
      position: { coord: moving ? here : leg.rest, heading: p?.heading ?? 0 },
      route: moving ? leg.route(here) : [leg.rest],
      remaining: moving ? [here, leg.target] : [leg.rest],
      ...roadFields(lines),
      etaMin: !moving ? 0 : lines ? minutesLeft(lines) : minutesFor(leftKm),
      remainingKm: Math.round(leftKm * 10) / 10,
      nav: moving
        ? { instruction: `Drive to ${target.title}`, road: target.subtitle }
        : { instruction: `At ${target.title}`, road: target.subtitle },
      ...(clock && { freeLoadingEndsAt: clock.freeEndsAt.toISOString() }),
      feeDueOn: ymd(dueOnFor(mondayOf(new Date()), (await this.settings.current()).feesDueDay)),
      tripKm: Math.round(b.distanceM / 1000),
      tripMin: Math.round(b.durationS / 60),
      truckImage: b.truckType.art ?? '',
      rated: b.ratings.length > 0,
      ...(next && { next }),
    };
  }

  /**
   * D-092: the next load the driver took while finishing `current` (the trip on their
   * phone), or null. With the finished trip still open, that is their current trip.
   */
  private async nextLoadView(driverId: string, current: Booking, here: LatLng | null) {
    const row =
      current.status === 'completed'
        ? await this.dispatch.currentTrip(this.prisma, driverId)
        : await this.dispatch.nextLoad(this.prisma, driverId);
    if (!row || row.id === current.id) return null;
    const b = await this.prisma.booking.findUniqueOrThrow({
      where: { id: row.id },
      include: { stops: true, customer: { include: { customer: true } } },
    });
    const s = sorted(b.stops);
    const m = moneyOf(b, await this.pendingFor(b));
    return {
      id: tripNumber(b.number),
      pickup: drivePlace(s[0]),
      dropoff: drivePlace(s[s.length - 1]),
      customer: { firstName: firstName(b.customer.customer?.fullName) },
      load: loadWords(b),
      cash: m.cash,
      keep: m.keep,
      toPickupKm: here ? Math.round(roadKm(here, coordOf(s[0])) * 10) / 10 : 0,
    };
  }

  /** DTrips: trips this driver finished, could not get paid for, or that the customer cancelled. */
  async pastTrips(driverId: string) {
    const rows = await this.prisma.booking.findMany({
      where: { driverId, status: { in: [...PAST_FOR_DRIVER] } },
      include: {
        stops: true,
        customer: { include: { customer: true } },
        events: { where: { kind: 'no_pay_reported' }, select: { id: true }, take: 1 },
        lateFee: { select: { amountP: true, removedAt: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    return rows.flatMap((b) => {
      const row = pastOf(b, b.events.length > 0);
      return row ? [row] : [];
    });
  }

  /** DTripDetail: one past trip, with a link to the delivery photo. */
  async pastTrip(driverId: string, id: string) {
    const b = await this.prisma.booking.findFirst({
      where: { number: numberOf(id), driverId, status: { in: [...PAST_FOR_DRIVER] } },
      include: {
        stops: true,
        customer: { include: { customer: true } },
        events: { where: { kind: 'no_pay_reported' }, select: { id: true }, take: 1 },
        evidence: { where: { kind: 'delivery', storageKey: { not: null } }, take: 1 },
        lateFee: { select: { amountP: true, removedAt: true } },
      },
    });
    const row = b && pastOf(b, b.events.length > 0);
    if (!b || !row) throw apiError(404, 'NOT_FOUND');
    const photo = b.evidence[0]?.storageKey;
    return { ...row, ...(photo && { deliveryPhotoUrl: await this.storage.link(photo) }) };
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
    // Spec §18: only loads this truck and driver can take; never a customer they blocked
    // or who blocked them (D-018). Two queries for the whole list, not two per load (D-061).
    const why = await this.dispatch.whyNotVehicleFor(
      this.prisma,
      d.vehicle.truckTypeId,
      rows,
      d.vehicle.id,
    );
    const blocked = await blockedAmong(
      this.prisma,
      driverId,
      rows.map((b) => b.customerId),
    );
    const out = [];
    for (const [i, b] of rows.entries()) {
      const mine = b.driverId === driverId;
      if (!mine && (why[i] || blocked.has(b.customerId))) continue;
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
        discountsUsed: { select: { label: true }, orderBy: { createdAt: 'asc' } },
        driver: { select: { phone: true, driver: { include: { presence: true } } } },
        events: { where: { kind: 'driver_cancelled' }, orderBy: { at: 'desc' }, take: 1 },
        evidence: { orderBy: { takenAt: 'asc' } },
        ratings: { where: { direction: 'customer_to_driver' } },
        lateFee: { select: { amountP: true, removedAt: true } },
      },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    const driverGone = b.events[0];
    const status = customerTripStatus(b, Boolean(driverGone));
    if (!status) throw apiError(404, 'NOT_FOUND');
    const rules = await this.rules();
    const s = sorted(b.stops);
    const pickup = s[0];
    const dropoff = s[s.length - 1];
    const leg = legOf(status, coordOf(pickup), coordOf(dropoff), s.slice(1, -1).map(coordOf));
    // The driver's profile; empty once they deleted the driver account (D-055 item 11): the
    // trip stays in the customer's history with "Former driver" and nothing about the person.
    const profile = b.driver?.driver ?? null;
    const former = Boolean(b.driver) && !profile;
    const p = profile?.presence;
    const known = p?.lat != null && p.lng != null ? { latitude: p.lat, longitude: p.lng } : null;
    const truckAt = known ?? leg.rest;
    // D-092: the driver took this load while finishing another trip nearby.
    const finishing =
      status === 'to_pickup' && b.driverId ? await this.finishing(b, truckAt) : null;
    const moving = !finishing && (status === 'to_pickup' || status === 'in_transit');
    const lines = moving ? await this.roadLines(b, status, known) : null;
    const leftKm = finishing
      ? finishing.km
      : lines
        ? lines.remainingM / 1000
        : moving
          ? roadKm(truckAt, leg.target)
          : 0;
    const clock = loadingClock(b, await this.seenArrived(b.id), rules);
    // Until the trip starts, the waiting fee is still running.
    const waitingP = b.loadedAt ? b.waitingFeeP : (clock?.waitingP ?? 0);
    // D-096: a late cancel fee from an earlier trip, taken when this one starts.
    const lateP = b.loadedAt ? b.lateFeeP : await this.pendingFor(b);
    const photo = async (key: string | null) => (key ? await this.storage.link(key) : undefined);
    // Always "on the truck" then "tied down" (CPhotos), whichever the phone sent first.
    const loading = b.evidence
      .filter((e) => e.kind === 'loading_on_truck' || e.kind === 'loading_tied_down')
      .sort((x, y) => (x.kind === y.kind ? 0 : x.kind === 'loading_on_truck' ? -1 : 1));
    const delivered = b.evidence.find((e) => e.kind === 'delivery');
    const deliveryUrl = await photo(delivered?.storageKey ?? null);
    const near = await this.places.reverse(truckAt);
    const nearArea = near ? (near.area ?? near.title) : '';
    const stale =
      p?.receivedAt && p.receivedAt < new Date(Date.now() - FRESH_SECONDS * 1000)
        ? p.receivedAt
        : null;
    const driverId = former ? null : b.driverId;
    const completed = driverId
      ? await this.prisma.booking.count({ where: { driverId, status: 'completed' } })
      : 0;
    const name = former ? FORMER_DRIVER : (profile?.fullName ?? 'Your driver');
    const review = await this.shownReview(driverId);
    // The driver's photo is the selfie staff checked against the Ghana Card (D-108).
    const selfie = driverId
      ? await this.prisma.driverFile.findUnique({
          where: { driverId_kind: { driverId, kind: 'selfie' } },
        })
      : null;
    const driverPhoto = await photo(selfie?.storageKey ?? null);
    return {
      id: tripNumber(b.number),
      status,
      driver: {
        id: driverId ?? '',
        name,
        firstName: former ? FORMER_DRIVER : firstName(name),
        initials: initials(name),
        rating: await this.ratingOf(driverId, 'customer_to_driver'),
        tripCount: completed,
        phone: (profile && b.driver?.phone) ?? '',
        ...(driverPhoto && { photoUrl: driverPhoto }),
        // What TON X checked before approving the driver (D-045).
        checks: profile
          ? ['Ghana Card checked', 'Driving licence checked', 'Truck papers checked']
          : [],
        ...(review && { review }),
      },
      vehicle: {
        truckTypeId: b.truckTypeId,
        name: b.truckType.name,
        plate: b.vehicle?.plate ?? '',
        image: b.truckType.art ?? '',
        colour: b.vehicle?.colour ?? '',
        year: b.vehicle?.year ?? 0,
        maxLoadKg: b.vehicle?.maxLoadKg ?? 0,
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
      route: moving ? leg.route(truckAt) : [leg.rest],
      remaining: moving ? [truckAt, leg.target] : [leg.rest],
      ...roadFields(lines),
      etaMin: finishing
        ? finishing.minutes
        : !moving
          ? 0
          : lines
            ? minutesLeft(lines)
            : minutesFor(leftKm),
      remainingKm: Math.round(leftKm * 10) / 10,
      ...(finishing && { finishing: finishing.kind }),
      distanceKm: Math.round(b.distanceM / 1000),
      durationMin: Math.round(b.durationS / 60),
      ...(stale &&
        moving && {
          signalLost: { since: stale.toISOString(), nearArea },
        }),
      ...(b.arrivedPickupAt && { arrivedAt: b.arrivedPickupAt.toISOString() }),
      ...(clock && { freeLoadingEndsAt: clock.freeEndsAt.toISOString() }),
      ...(driverGone &&
        status === 'driver_cancelled' && {
          driverCancelReason: reasonWords((driverGone.data as { reason?: string } | null)?.reason),
        }),
      freeLoadingMin: rules.freeLoadingMin,
      waitingPerMin: toCedis(rules.waitingPerMinP),
      lateCancelFee: toCedis(rules.lateCancelP),
      price: {
        total: toCedis(b.totalP + (b.loadedAt ? 0 : waitingP + lateP)),
        baseFare: toCedis(b.baseFareP),
        distanceFare: toCedis(b.distanceFareP),
        helpersFare: toCedis(b.helpersFareP),
        helpers: b.helpers,
        discount: toCedis(b.discountP),
        ...(b.promo && { promoCode: b.promo.code }),
        // Staff discounts used on this trip (D-033): their label, or "2 discounts".
        ...(b.staffDiscountP > 0 &&
          b.discountsUsed.length > 0 && {
            discountLabel: discountsLabel(b.discountsUsed.map((d) => d.label)),
          }),
        waitingFee: toCedis(waitingP),
        ...(lateP > 0 && { lateFee: toCedis(lateP) }),
      },
      // The two loading photos, once the driver started the trip (CPhotos).
      loadingPhotos: await Promise.all(
        loading.map(async (e) => ({
          label: LOADING_LABEL[e.kind as keyof typeof LOADING_LABEL],
          ...(e.storageKey && { url: await photo(e.storageKey) }),
        })),
      ),
      ...(b.deliveredAt &&
        b.receivedBy && {
          delivery: {
            receivedBy: b.receivedBy,
            at: b.deliveredAt.toISOString(),
            ...(deliveryUrl && { photoUrl: deliveryUrl }),
          },
        }),
      ...(b.receiverName && {
        receiver: { name: b.receiverName, phone: b.receiverPhone ?? '' },
      }),
      ...(b.ratings[0] && { rating: b.ratings[0].stars }),
      // The tracking link is made with POST /trips/:id/tracking-link (the app builds it).
      shareUrl: '',
      createdAt: b.createdAt.toISOString(),
      goods: { kind: GOODS_NAME[b.goodsKind], weight: WEIGHT_NAME[b.weight], helpers: b.helpers },
      // D-096: cancelled after the driver arrived; the fee unless staff removed it.
      ...(b.cancelledAt && {
        cancelled: {
          at: b.cancelledAt.toISOString(),
          fee: b.lateFee && !b.lateFee.removedAt ? toCedis(b.lateFee.amountP) : 0,
        },
      }),
    };
  }

  /**
   * D-092: when the driver of `b` (a next load) is still finishing another trip: what the
   * customer is told, and minutes and km to the pickup through that trip's drop-off (the
   * rest of the drive, offloading, being paid). Estimates: no road is asked, so the other
   * customer's places are never drawn.
   */
  private async finishing(b: Booking, truckAt: LatLng) {
    const first = await this.dispatch.currentTrip(this.prisma, b.driverId ?? '');
    if (!first || first.id === b.id) return null;
    const end = await this.prisma.bookingStop.findFirst({
      where: { bookingId: first.id },
      orderBy: { seq: 'desc' },
    });
    if (!end) return null;
    const pickup = await this.prisma.bookingStop.findFirstOrThrow({
      where: { bookingId: b.id },
      orderBy: { seq: 'asc' },
    });
    const driving = first.status === 'in_transit' ? roadKm(truckAt, coordOf(end)) : 0;
    const sinceArrived = first.arrivedDropoffAt
      ? (Date.now() - first.arrivedDropoffAt.getTime()) / 60_000
      : 0;
    // Offloading left: all of it on the way, what is left of it at the drop-off, a few
    // minutes to be paid after.
    const offload =
      first.status === 'arrived_dropoff'
        ? Math.max(5, OFFLOAD_MINUTES - sinceArrived)
        : first.status === 'delivered'
          ? 5
          : OFFLOAD_MINUTES;
    const after = roadKm(coordOf(end), coordOf(pickup));
    return {
      kind: finishingOf(first.status),
      km: driving + after,
      minutes: Math.round((driving ? minutesFor(driving) : 0) + offload + minutesFor(after)),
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
      -- The nearest 20, not any 20 within 10 km.
      ORDER BY p.location <-> ST_SetSRID(ST_MakePoint(${at.longitude}, ${at.latitude}), 4326)::geography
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

  /** Share of offers accepted in the last 30 days, as in the driver app's score. */
  private acceptRates(list: Nearby[]) {
    return acceptedShares(
      this.prisma,
      list.map((c) => c.driverId),
    );
  }

  /** ALive: every truck online or on a trip, with the server's check of its position. */
  async liveTrucks() {
    const now = new Date();
    const presences = await this.prisma.driverPresence.findMany({
      where: { online: true },
      include: {
        driver: {
          include: {
            user: {
              select: {
                phone: true,
                blocks: {
                  where: {
                    scope: 'driver',
                    liftedAt: null,
                    OR: [{ until: null }, { until: { gt: now } }],
                  },
                  select: { id: true },
                },
              },
            },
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
      // A blocked driver leaves the map at once (D-030); one finishing a trip stays until it ends.
      if (p.driver.user.blocks.length && !trip) continue;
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
        status: !trip
          ? ('free' as const)
          : trip.status === 'accepted' || trip.status === 'arrived_pickup'
            ? ('to_pickup' as const)
            : ('on_trip' as const),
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
  const dropoff = s[s.length - 1];
  const stage = LIVE_STAGE[t.status] ?? 'to_pickup';
  const target = stage === 'to_pickup' || stage === 'at_pickup' ? pickup : dropoff;
  const km = stage === 'to_pickup' || stage === 'on_the_way' ? roadKm(at, coordOf(target)) : 0;
  return {
    id: tripNumber(t.number),
    from: pickup.area ?? pickup.title,
    to: dropoff.area ?? dropoff.title,
    minutesLeft: km ? minutesFor(km) : 0,
    kmLeft: Math.round(km * 10) / 10,
    stage,
  };
}

const LIVE_STAGE: Partial<
  Record<BookingStatus, 'to_pickup' | 'at_pickup' | 'on_the_way' | 'at_dropoff'>
> = {
  accepted: 'to_pickup',
  arrived_pickup: 'at_pickup',
  in_transit: 'on_the_way',
  arrived_dropoff: 'at_dropoff',
  delivered: 'at_dropoff',
};

/** The leg of the trip a screen shows: where it goes, and where the truck rests between legs. */
function legOf(
  /** to_pickup, at_pickup, in_transit; anything later rests at the drop-off. */
  stage: string,
  pickup: LatLng,
  dropoff: LatLng,
  /** Stops between the pickup and the drop-off, in order. */
  stops: LatLng[] = [],
) {
  if (stage === 'to_pickup')
    return { target: pickup, rest: pickup, route: (here: LatLng) => [here, pickup] };
  if (stage === 'at_pickup') return { target: pickup, rest: pickup, route: () => [pickup] };
  if (stage === 'in_transit')
    return { target: dropoff, rest: pickup, route: () => [pickup, ...stops, dropoff] };
  return { target: dropoff, rest: dropoff, route: () => [dropoff] };
}

/**
 * The road line fields of a trip view (D-076): the whole leg and what is left of it, as
 * encoded polylines. Left out without a road line (the apps draw `route` / `remaining`).
 */
function roadFields(lines: LegLines | null) {
  if (!lines) return {};
  return {
    routePolyline: lines.routePolyline,
    ...(lines.remainingPolyline && { remainingPolyline: lines.remainingPolyline }),
  };
}

/** The driver app's stage of the trip (D-006 → DriverTripStatus). */
function driverTripStatus(status: BookingStatus) {
  switch (status) {
    case 'arrived_pickup':
      return 'at_pickup' as const;
    case 'in_transit':
      return 'in_transit' as const;
    case 'arrived_dropoff':
      return 'at_dropoff' as const;
    case 'delivered':
      return 'collect' as const;
    case 'completed':
      return 'done' as const;
    default:
      return 'to_pickup' as const;
  }
}

/** Trips that show on the driver's Trips tab. */
const PAST_FOR_DRIVER = ['completed', 'delivered', 'disputed', 'cancelled_by_customer'] as const;

/** A past-trip row; null for a delivered trip still waiting for its cash. */
function pastOf(
  b: FullBooking & {
    customer: { customer: { fullName: string | null } | null };
    lateFee: { amountP: number; removedAt: Date | null } | null;
  },
  noPay: boolean,
) {
  const s = sorted(b.stops);
  const m = moneyOf(b);
  const status =
    b.status === 'completed'
      ? ('completed' as const)
      : b.status === 'disputed'
        ? ('unpaid' as const)
        : b.status === 'delivered'
          ? noPay
            ? ('unpaid' as const)
            : null
          : ('cancelled' as const);
  if (!status) return null;
  const at = b.completedAt ?? b.deliveredAt ?? b.cancelledAt ?? b.updatedAt;
  // No fee on a fare the driver did not receive, nor on a cancelled one.
  const paid = status === 'completed';
  return {
    id: tripNumber(b.number),
    at: at.toISOString(),
    status,
    pickup: { title: s[0].title, subtitle: s[0].subtitle },
    dropoff: { title: s[s.length - 1].title, subtitle: s[s.length - 1].subtitle },
    customerName: b.customer.customer?.fullName ?? 'Customer',
    km: Math.round(b.distanceM / 1000),
    min: Math.round(b.durationS / 60),
    cash: status === 'cancelled' ? 0 : m.cash,
    fee: paid ? m.fee : 0,
    keep: paid ? m.keep : 0,
    // D-096: collected for TON X with this trip; part of `cash` and `fee`.
    ...(paid && m.lateFee > 0 && { lateFee: m.lateFee }),
    // D-096: the customer cancelled after this driver came; it comes off their fees once
    // the customer pays it with a later trip.
    ...(b.lateFee && !b.lateFee.removedAt && { lateCancelCredit: toCedis(b.lateFee.amountP) }),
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
    // Closed by staff as not paid: still the delivered trip, waiting for its cash.
    case 'disputed':
      return 'delivered' as const;
    // Shown as a receipt on the Trips tab, with or without a driver. Staff can cancel for
    // the driver's side (D-053 follow-up): a receipt as well.
    case 'cancelled_by_customer':
    case 'cancelled_by_driver':
      return 'cancelled' as const;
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
