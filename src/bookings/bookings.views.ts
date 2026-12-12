import { z } from 'zod';
import { latLng } from '../maps/geo.js';

const placeOut = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string(),
  area: z.string().optional(),
  coord: latLng,
  note: z.string().optional(),
});

/** A sent booking ("Finding a driver", CScheduled). */
export const bookingSummary = z.object({
  bookingId: z.string(),
  truckTypeId: z.string(),
  pickup: placeOut,
  dropoff: placeOut,
  stops: z.array(placeOut),
  /** Cedis, after any promo. */
  total: z.number(),
  distanceKm: z.number().int(),
  when: z.object({
    mode: z.enum(['now', 'later']),
    day: z.string().optional(),
    time: z.string().optional(),
  }),
  /** The driver who took a later trip (D-051). */
  driverName: z.string().optional(),
  cancelled: z.boolean().optional(),
});

export const bookingStatusView = z.object({
  bookingId: z.string(),
  status: z.enum(['searching', 'driver_found', 'scheduled', 'no_driver', 'cancelled']),
  /** 0–1, how far through the search. */
  progress: z.number(),
});

export const bookingCreated = z.object({ bookingId: z.string() });

/** One line of the Trips tab (CTripsActive, CTrips). */
export const tripSummary = z.object({
  id: z.string(),
  listStatus: z.enum(['active', 'scheduled', 'delivered', 'cancelled']),
  pickup: placeOut,
  dropoff: placeOut,
  truckName: z.string(),
  truckImage: z.string(),
  /** Cedis; for a cancelled booking, the cancel fee (0 = no charge). */
  total: z.number(),
  /** When it was booked (past) or the pickup time (booked for later). */
  date: z.iso.datetime(),
  /** A trip with a driver on the way (active). Later stages come with step 4. */
  tripStatus: z
    .enum(['to_pickup', 'at_pickup', 'in_transit', 'at_dropoff', 'delivered'])
    .optional(),
  driverFirstName: z.string().optional(),
  /** Minutes until the truck reaches the pickup (to_pickup) or the drop-off (in_transit). */
  etaMin: z.number().int().optional(),
});

const adminStatus = z.enum([
  'no_driver',
  'scheduled',
  'to_pickup',
  'at_pickup',
  'on_the_way',
  'at_dropoff',
  'delivered',
  'cancelled',
]);
const adminLatLng = z.object({ lat: z.number(), lng: z.number() });
const adminPlace = z.object({ address: z.string(), area: z.string(), at: adminLatLng });

export const adminBookingList = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      customer: z.string(),
      truck: z.string(),
      route: z.string(),
      status: adminStatus,
      fare: z.number(),
      createdAt: z.iso.datetime(),
    }),
  ),
  total: z.number().int(),
});

/** A money change on a trip (ARefund; D-029, D-032). Amounts are cedis. */
export const adjustmentView = z.object({
  id: z.string(),
  kind: z.enum(['discount', 'lower_fee', 'cash_refund']),
  amount: z.number(),
  reason: z.string(),
  by: z.string(),
  byId: z.string(),
  at: z.iso.datetime(),
  status: z.enum(['done', 'waiting_approval', 'declined']),
  /** The second admin, once decided. */
  decidedBy: z.string().optional(),
});

/** ABooking: the trip page, every stage of the trip (D-053). */
export const adminBooking = z.object({
  id: z.string(),
  status: adminStatus,
  createdAt: z.iso.datetime(),
  customer: z.object({ id: z.string(), name: z.string(), phone: z.string() }),
  truck: z.object({ type: z.string(), art: z.string().optional() }),
  pickup: adminPlace,
  dropoff: adminPlace,
  load: z.object({ goods: z.string(), weight: z.string(), helpers: z.number().int() }),
  /** The customer's photos of the goods (CGoods, D-110), oldest first: 5-minute links. */
  loadPhotos: z.array(z.object({ id: z.string(), url: z.string() })),
  money: z.object({
    fare: z.number(),
    cashToCollect: z.number(),
    feePct: z.number(),
    feeDriverOwes: z.number(),
    driverKeeps: z.number(),
    /** Loading time past the free minutes; the driver keeps it, no fee on it (D-053). */
    waitingFee: z.number(),
    /**
     * D-096: a late cancel fee from the customer's earlier trip, collected in this trip's
     * cash for TON X (in the fee the driver owes).
     */
    lateFee: z.number().optional(),
    /**
     * D-096: this trip was cancelled after the driver arrived. Owed: the customer has not
     * paid it yet; collecting: a later trip took it (credited to this driver once that trip
     * is paid); removed: staff removed it.
     */
    lateCancelFee: z
      .object({ amount: z.number(), state: z.enum(['owed', 'collecting', 'removed']) })
      .optional(),
    /** Money changes by staff (ARefund), oldest first. */
    adjustments: z.array(adjustmentView),
    /**
     * The most each kind of change can be now (cedis), after the changes already made or
     * waiting: 0 when it cannot be made (D-029).
     */
    limits: z.object({ discount: z.number(), lower_fee: z.number(), cash_refund: z.number() }),
    /** Changes over this (cedis) wait for a second admin: Settings (D-032, D-066 follow-up). */
    secondAdminOver: z.number(),
  }),
  events: z.array(
    z.object({
      at: z.iso.datetime(),
      text: z.string(),
      /** For support to look at: arrived far from the pin, PIN wrong offline, not paid… */
      flag: z.string().optional(),
      /** Sent later from the driver's phone (no internet at the time). */
      queued: z.boolean().optional(),
    }),
  ),
  route: z.array(adminLatLng),
  /**
   * The trip's road from the pickup through the stops to the drop-off, as a Google encoded
   * polyline (precision 5), when the trip maps already keep one (D-076). Never asked from
   * Google for this page.
   */
  routePolyline: z.string().optional(),
  /** The driver who has the load (D-051). */
  driver: z
    .object({ id: z.string(), name: z.string(), phone: z.string(), plate: z.string() })
    .optional(),
  /** Where that driver's truck is, while they are online. */
  truckAt: z.object({ position: adminLatLng, heading: z.number() }).optional(),
  waitingSince: z.iso.datetime().optional(),
  pickupAt: z.iso.datetime().optional(),
  note: z.string().optional(),
  /** Three wrong loading PINs: support calls the customer, then unlocks it. */
  pinLocked: z.boolean().optional(),
  /** Staff who booked it for a caller (D-040); absent for app bookings. */
  bookedBy: z.string().optional(),
  /** Staff can cancel it: up to the pickup, before loading (D-053 follow-up). */
  cancellable: z.boolean().optional(),
  /** Staff can close it: delivered and waiting for the cash, or closed as not paid. */
  closable: z.boolean().optional(),
  /** Closed as not paid (DISPUTED): no fee on it; the customer owes the cash. */
  unpaid: z.boolean().optional(),
});

const proofPhoto = z.object({
  id: z.string(),
  kind: z.enum(['loading_on_truck', 'loading_tied_down', 'delivery']),
  label: z.string(),
  /** On the driver's phone. */
  takenAt: z.iso.datetime(),
  /** When the file reached TON X; missing while it is still on its way. */
  receivedAt: z.iso.datetime().optional(),
  /** Opens the photo until `expiresAt`; missing while it is still on its way. */
  url: z.string().optional(),
});

const proofRating = z.object({
  stars: z.number().int(),
  tags: z.array(z.string()),
  comment: z.string().optional(),
  /** A held or hidden review is shown to staff here as it was written. */
  review: z.enum(['none', 'published', 'held', 'hidden']),
  at: z.iso.datetime(),
});

/**
 * ABooking "Proof of delivery" (D-077): what the trip left as evidence, for staff with
 * `complaints.evidence`. Opening it is a security record; photo links stop at `expiresAt`.
 */
export const tripProof = z.object({
  id: z.string(),
  loading: z.object({
    /** "Goods on the truck", then "Load tied down". */
    photos: z.array(proofPhoto),
    /** The PIN was checked and the trip started (on the driver's phone). */
    pinCheckedAt: z.iso.datetime().optional(),
    /** Started without internet: the PIN could not be checked at the time. */
    pinQueued: z.boolean().optional(),
    /** For support: a wrong or locked PIN while offline. */
    pinFlag: z.string().optional(),
    /** Wrong PINs typed before it started. */
    wrongPins: z.number().int(),
  }),
  delivery: z.object({
    deliveredAt: z.iso.datetime().optional(),
    /** Sent later from the driver's phone (no internet at the time). */
    queued: z.boolean().optional(),
    receivedBy: z.string().optional(),
    /** The receiver's signature: SVG path data only ("M x y L x y …"), exactly as stored. */
    signature: z.string().optional(),
    /** A stored signature that is not plain path data is never sent (it should not happen). */
    signatureUnreadable: z.boolean().optional(),
    photo: proofPhoto.optional(),
    /**
     * Where the truck was when the driver marked it delivered: the truck's saved track
     * within 5 minutes (`track`), else the position the phone sent with the step (`phone`).
     */
    position: z
      .object({
        lat: z.number(),
        lng: z.number(),
        accuracyM: z.number().optional(),
        at: z.iso.datetime().optional(),
        source: z.enum(['track', 'phone']),
        /** Straight-line metres to the drop-off pin. */
        metresFromDropoff: z.number().int(),
      })
      .optional(),
  }),
  cash: z.object({
    /** Cedis the driver collects. */
    amount: z.number(),
    /** The customer tapped "I have paid". */
    customerPaidAt: z.iso.datetime().optional(),
    /** The driver tapped "I have the cash": the trip is completed. */
    driverConfirmedAt: z.iso.datetime().optional(),
    /** Staff checked the cash with the customer (APayments "Mark paid"). */
    staffChecked: z
      .object({ at: z.iso.datetime(), by: z.string(), how: z.string().optional() })
      .optional(),
    /** The driver reported that the customer did not pay. */
    notPaidReportedAt: z.iso.datetime().optional(),
    /** Closed as not paid (DISPUTED). */
    unpaid: z.boolean().optional(),
  }),
  ratings: z.object({
    byCustomer: proofRating.optional(),
    byDriver: proofRating.optional(),
  }),
  /** When the photo links stop working: open the proof again for new ones. */
  expiresAt: z.iso.datetime(),
});
