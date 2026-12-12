import { z } from 'zod';
import { latLng } from '../maps/geo.js';

// ——— Requests ———

/**
 * One position from the phone. Ranges are loose on purpose: a point outside Ghana or too
 * imprecise is refused and counted by the server's checks (D-051), not answered with 400,
 * so the admin live map can see a phone sending bad positions.
 */
export const pointIn = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  /** Metres, as the phone reports it. */
  accuracy: z.number().min(0).max(100_000),
  /** Degrees from north. */
  heading: z.number().min(-1).max(360).nullable().optional(),
  /** Metres per second, as the phone reports it. */
  speed: z.number().min(-1).max(200).nullable().optional(),
  /** When the phone took it (ISO). */
  at: z.iso.datetime({ offset: true }),
});

export const onlineBody = z.object({ position: pointIn });
export type OnlineBody = z.infer<typeof onlineBody>;

/** Positions saved since the last send, oldest or newest first (the server sorts them). */
export const locationBody = z.object({ points: z.array(pointIn).min(1).max(20) });
export type LocationBody = z.infer<typeof locationBody>;

export const driverCancelBody = z.object({
  reason: z
    .object({
      code: z.string().regex(/^[a-z_]{2,40}$/),
      text: z.string().trim().max(300).optional(),
    })
    .optional(),
});
export type DriverCancelBody = z.infer<typeof driverCancelBody>;

export const nearbyQuery = z.object({
  lat: z.coerce.number(),
  lng: z.coerce.number(),
});

export const assignBody = z.object({
  driverId: z.uuid(),
});
export type AssignBody = z.infer<typeof assignBody>;

// ——— Answers ———

const coord = z.object({ latitude: z.number(), longitude: z.number() });
const drivePlace = z.object({
  title: z.string(),
  subtitle: z.string(),
  coord,
  note: z.string().optional(),
});
const person = z.object({
  name: z.string(),
  firstName: z.string(),
  initials: z.string(),
  phone: z.string(),
});

/** DOffline / DOnline. */
export const driverStatusView = z.object({
  online: z.boolean(),
  /** Cedis kept today. */
  todayKeep: z.number(),
  area: z.string(),
  /** The last position the server accepted; absent while offline. */
  position: z.object({ coord, heading: z.number() }).optional(),
  busyAreas: z.array(z.object({ name: z.string(), coord, strong: z.boolean().optional() })),
  blocked: z.object({ reason: z.string(), until: z.string() }).optional(),
  /**
   * Online, and the phone's last positions were refused as dated in the future, with none
   * accepted since: its clock is ahead, so no loads can be matched ("Your phone's time is
   * wrong").
   */
  clockAhead: z.literal(true).optional(),
});

export const locationResult = z.object({
  accepted: z.number().int(),
  /** Points refused by the checks (imprecise, future, old, outside Ghana, out of order, jump). */
  refused: z.number().int(),
  onTrip: z.boolean(),
});

/** DRequest: a load offered for 20 seconds. */
export const offerView = z.object({
  id: z.string(),
  expiresAt: z.string(),
  /** Seconds left, by the server's clock (phone clocks are often off). */
  expiresInSec: z.number().int(),
  cash: z.number(),
  keep: z.number(),
  /** D-096: a late cancel fee from the customer's earlier trip, in the cash; it goes to TON X. */
  lateFee: z.number().optional(),
  pickup: drivePlace,
  dropoff: drivePlace,
  /** To the pickup by road with Google (D-079), otherwise the estimate; one decimal. */
  toPickupKm: z.number(),
  /** Driving minutes to the pickup, without traffic (D-079), at least 1. */
  toPickupMin: z.number().int(),
  toPickupPolyline: z
    .string()
    .optional()
    .describe(
      'The road from the truck to the pickup, as a Google encoded polyline (precision 5). Only with road routes, when Google answered in time (D-079); otherwise draw a straight line.',
    ),
  tripKm: z.number().int(),
  tripMin: z.number().int(),
  load: z.string(),
  /**
   * The customer's photos of the goods (D-110, on the offer too by the owner's choice),
   * oldest first: 5-minute links. They arrive just after the booking, so an offer read again
   * may show more.
   */
  loadPhotos: z.array(z.object({ id: z.string(), url: z.string() })),
  helpers: z.number().int(),
  /** Rating 0: no ratings yet (ratings come with step 4). */
  customer: z.object({ firstName: z.string(), rating: z.number() }),
  truckImage: z.string(),
  /** D-092: offered while finishing a trip; the load starts after that trip. */
  afterTrip: z.boolean().optional(),
});

/**
 * Road lines (D-076): Google encoded polylines, precision 5. Sent only when the maps
 * provider gives road lines (Google); without them the apps draw `route` / `remaining`.
 */
const roadLine = z.string().optional();
const ROUTE_LINE =
  'The whole leg by road (to the pickup from where the truck was when it was first asked, or from the pickup through the stops to the drop-off), as a Google encoded polyline (precision 5). Only with road routes.';
const REMAINING_LINE =
  'What is left of the leg, from the spot on the road nearest the truck to the destination, as a Google encoded polyline (precision 5). Only with road routes.';

/** DToPickup and on. Arriving, loading and the rest come with step 4. */
export const driverTripView = z.object({
  id: z.string(),
  status: z.enum([
    'to_pickup',
    'at_pickup',
    'in_transit',
    'at_dropoff',
    'collect',
    'done',
    'cancelled',
  ]),
  customer: person.extend({
    rating: z.number(),
    /** The customer's profile photo (D-107): a short-lived link, absent when there is none. */
    photoUrl: z.string().optional(),
  }),
  receiver: person,
  pickup: drivePlace,
  dropoff: drivePlace,
  load: z.string(),
  /** The customer's photos of the goods (CGoods, D-110), oldest first: 5-minute links. */
  loadPhotos: z.array(z.object({ id: z.string(), url: z.string() })),
  helpers: z.number().int(),
  price: z.object({
    baseFare: z.number(),
    distanceKm: z.number(),
    distanceFare: z.number(),
    helpersFare: z.number(),
    total: z.number(),
    fee: z.number(),
    keep: z.number(),
    /** D-096: a late cancel fee from the customer's earlier trip, in the cash; it goes to TON X. */
    lateFee: z.number().optional(),
  }),
  position: z.object({ coord, heading: z.number() }),
  route: z.array(coord),
  remaining: z.array(coord),
  routePolyline: roadLine.describe(ROUTE_LINE),
  remainingPolyline: roadLine.describe(REMAINING_LINE),
  etaMin: z.number().int(),
  remainingKm: z.number(),
  nav: z.object({ instruction: z.string(), road: z.string() }),
  freeLoadingEndsAt: z.string().optional(),
  feeDueOn: z.string(),
  tripKm: z.number().int(),
  tripMin: z.number().int(),
  truckImage: z.string(),
  rated: z.boolean().optional(),
  /** D-092: the next load the driver took while finishing this trip; it starts after it. */
  next: z
    .object({
      id: z.string(),
      pickup: drivePlace,
      dropoff: drivePlace,
      customer: z.object({ firstName: z.string() }),
      load: z.string(),
      cash: z.number(),
      keep: z.number(),
      /** From where the truck is now, straight line × 1.18; one decimal. */
      toPickupKm: z.number(),
    })
    .optional(),
});

/** DTripsAhead. */
export const aheadLoadView = z.object({
  id: z.string(),
  startsAt: z.string(),
  pickup: z.object({ title: z.string(), subtitle: z.string() }),
  dropoff: z.object({ title: z.string(), subtitle: z.string() }),
  keep: z.number(),
  mine: z.boolean(),
});

/** CHome: a free truck nearby, blurred to about 100 m, with an id that changes each time. */
export const nearbyTruckView = z.object({
  id: z.string(),
  truckTypeId: z.string(),
  categoryId: z.enum(['light', 'cargo', 'towing', 'container']),
  coord,
  heading: z.number(),
  etaMin: z.number().int(),
});

const customerPlace = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string(),
  area: z.string().optional(),
  coord: latLng,
  note: z.string().optional(),
});

/** COnWay and the live trip. */
export const customerTripView = z.object({
  id: z.string(),
  status: z.enum([
    'to_pickup',
    'at_pickup',
    'in_transit',
    'at_dropoff',
    'delivered',
    'paid',
    'cancelled',
    'driver_cancelled',
  ]),
  driver: z.object({
    id: z.string(),
    name: z.string(),
    firstName: z.string(),
    initials: z.string(),
    /** 0: no ratings yet (ratings come with step 4). */
    rating: z.number(),
    tripCount: z.number().int(),
    phone: z.string(),
    /** The selfie checked at approval (D-108): a 5-minute link, absent without one. */
    photoUrl: z.string().optional(),
    checks: z.array(z.string()),
    /**
     * The newest written review shown to customers (never a held or hidden one). `id` is
     * the rating's id, for "Report this review".
     */
    review: z
      .object({ id: z.string(), text: z.string(), by: z.string(), month: z.string() })
      .optional(),
  }),
  vehicle: z.object({
    truckTypeId: z.string(),
    name: z.string(),
    plate: z.string(),
    image: z.string(),
    /** The truck's description on the driver profile ("White 2019, carries up to 5000 kg"). */
    colour: z.string(),
    year: z.number().int(),
    maxLoadKg: z.number().int(),
  }),
  pickup: customerPlace,
  dropoff: customerPlace,
  stops: z.array(customerPlace),
  /** Read out to the driver at loading. */
  pin: z.string(),
  truck: z.object({ coord, heading: z.number(), updatedAt: z.string() }),
  driverStartArea: z.string(),
  route: z.array(coord),
  remaining: z.array(coord),
  routePolyline: roadLine.describe(ROUTE_LINE),
  remainingPolyline: roadLine.describe(REMAINING_LINE),
  etaMin: z.number().int(),
  remainingKm: z.number(),
  distanceKm: z.number().int(),
  durationMin: z.number().int(),
  signalLost: z.object({ since: z.string(), nearArea: z.string() }).optional(),
  /**
   * D-092: the driver took this load while finishing another trip nearby: `trip` while
   * still driving to it or waiting to be paid, `offloading` at its drop-off. `etaMin`
   * includes finishing it. No road line meanwhile (the other trip's places stay private).
   */
  finishing: z.enum(['trip', 'offloading']).optional(),
  driverCancelReason: z.string().optional(),
  freeLoadingMin: z.number().int(),
  waitingPerMin: z.number(),
  lateCancelFee: z.number(),
  price: z.object({
    total: z.number(),
    baseFare: z.number(),
    distanceFare: z.number(),
    helpersFare: z.number(),
    helpers: z.number().int(),
    discount: z.number(),
    promoCode: z.string().optional(),
    /** The staff discount's label when the discount is one (D-033), or "2 discounts". */
    discountLabel: z.string().optional(),
    waitingFee: z.number(),
    /** D-096: a late cancel fee from an earlier trip, taken when this trip starts. */
    lateFee: z.number().optional(),
  }),
  loadingPhotos: z.array(z.object({ label: z.string(), url: z.string().optional() })),
  shareUrl: z.string(),
  createdAt: z.string(),
  goods: z.object({ kind: z.string(), weight: z.string(), helpers: z.number().int() }),
  cancelled: z.object({ at: z.string(), fee: z.number() }).optional(),
});

/** ADispatch "Closest free drivers". */
export const candidateView = z.object({
  driverId: z.string(),
  name: z.string(),
  truck: z.string(),
  km: z.number().int(),
  minutes: z.number().int(),
  /** Offers accepted in the last 30 days, %; 100 for a driver never asked. */
  score: z.number().int(),
});

/** ALive. */
export const liveFleetView = z.object({
  trucks: z.array(
    z.object({
      id: z.string(),
      plate: z.string(),
      type: z.string(),
      art: z.string().optional(),
      category: z.enum(['light', 'cargo', 'towing', 'container']),
      status: z.enum(['free', 'to_pickup', 'on_trip']),
      driver: z.object({ id: z.string(), name: z.string(), phone: z.string() }),
      position: z.object({ lat: z.number(), lng: z.number() }),
      heading: z.number(),
      lastSignalAt: z.string(),
      place: z.string(),
      /** The server's check: `jump` after a refused jump, `stale` when the phone went quiet. */
      positionCheck: z.enum(['ok', 'jump', 'stale']),
      trip: z
        .object({
          id: z.string(),
          from: z.string(),
          to: z.string(),
          minutesLeft: z.number().int(),
          kmLeft: z.number(),
          stage: z.enum(['to_pickup', 'at_pickup', 'on_the_way', 'at_dropoff']),
        })
        .optional(),
    }),
  ),
  at: z.string(),
});
