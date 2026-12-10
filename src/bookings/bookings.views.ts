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
  /** Driver confirmed for a later trip (dispatch, step 3). */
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

const adjustment = z.object({
  id: z.string(),
  kind: z.enum(['discount', 'lower_fee', 'cash_refund']),
  amount: z.number(),
  reason: z.string(),
  by: z.string(),
  byId: z.string(),
  at: z.iso.datetime(),
  status: z.enum(['done', 'waiting_approval', 'declined']),
  decidedBy: z.string().optional(),
});

/** ABooking: everything the trip page shows that exists before dispatch. */
export const adminBooking = z.object({
  id: z.string(),
  status: adminStatus,
  createdAt: z.iso.datetime(),
  customer: z.object({ id: z.string(), name: z.string(), phone: z.string() }),
  truck: z.object({ type: z.string(), art: z.string().optional() }),
  pickup: adminPlace,
  dropoff: adminPlace,
  load: z.object({ goods: z.string(), weight: z.string(), helpers: z.number().int() }),
  money: z.object({
    fare: z.number(),
    cashToCollect: z.number(),
    feePct: z.number(),
    feeDriverOwes: z.number(),
    driverKeeps: z.number(),
    /** Money changes by staff (ARefund); none until they are built (step 4). */
    adjustments: z.array(adjustment),
  }),
  events: z.array(z.object({ at: z.iso.datetime(), text: z.string() })),
  route: z.array(adminLatLng),
  waitingSince: z.iso.datetime().optional(),
  pickupAt: z.iso.datetime().optional(),
  note: z.string().optional(),
});
