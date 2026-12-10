import { z } from 'zod';
import { ghanaPhone } from '../auth/auth.schemas.js';
import { GHANA } from '../maps/geo.js';
import { goodsKind, MAX_HELPERS, weightBand } from '../quotes/quotes.schemas.js';

/** The dashboard's coordinates ({lat, lng}), inside Ghana. */
const adminCoord = z.object({
  lat: z.number().min(GHANA.south).max(GHANA.north),
  lng: z.number().min(GHANA.west).max(GHANA.east),
});

/** A place from the place search, as the dashboard picked it (D-040). */
export const pickedPlace = z.object({
  id: z.string().max(100),
  /** "Kaneshie Market" */
  title: z.string().trim().min(1).max(120),
  /** "Kaneshie, Accra" */
  subtitle: z.string().trim().max(200),
  /** "Kaneshie Market, Kaneshie, Accra" */
  address: z.string().trim().min(1).max(330),
  /** Short name for "Kasoa to Nsawam". */
  area: z.string().trim().min(1).max(80),
  at: adminCoord,
});
export type PickedPlace = z.infer<typeof pickedPlace>;

export const placesQuery = z.object({ q: z.string().trim().max(80) });

export const bookableTruck = z.object({
  typeId: z.uuid(),
  name: z.string(),
  category: z.enum(['light', 'cargo', 'towing', 'container']),
  canCarry: z.string(),
  art: z.string().optional(),
});

export const lookupQuery = z.object({ phone: ghanaPhone });

export const customerLookup = z.object({
  customer: z
    .object({
      id: z.uuid(),
      name: z.string(),
      /** Finished trips (delivered or completed). */
      trips: z.number().int(),
      /** Blocked customers cannot book (D-033). */
      blocked: z.object({ until: z.iso.datetime().optional(), reason: z.string() }).optional(),
    })
    .nullable(),
});

export const staffQuoteBody = z.object({
  pickup: adminCoord,
  dropoff: adminCoord,
  typeId: z.uuid(),
  helpers: z.number().int().min(0).max(MAX_HELPERS),
  /** Once chosen, so a truck that cannot carry them is marked (Spec §18). */
  goods: z.object({ kind: goodsKind, weight: weightBand }).optional(),
});
export type StaffQuoteBody = z.infer<typeof staffQuoteBody>;

/** The price line by line (D-040), from the saved prices; cedis. */
export const staffQuote = z.object({
  km: z.number().int(),
  minutes: z.number().int(),
  baseFare: z.number(),
  perKm: z.number(),
  distanceFare: z.number(),
  helperEach: z.number(),
  helpersFare: z.number(),
  /** Whole cedis, what the caller pays the driver in cash. */
  total: z.number(),
  /** Changes when the prices used here change; booking with an old one answers PRICE_CHANGED. */
  priceVersion: z.string(),
  /** Spec §18: a truck of this type can take this journey now. */
  eligible: z.boolean(),
  reason: z.enum(['too_far', 'goods', 'too_heavy', 'none']).optional(),
  /** True while the development stand-in guesses road distances. */
  estimate: z.boolean(),
});

/** Later pickups: at least 1 hour ahead, up to 7 days, 6:00 to 20:00 on the half hour (D-040). */
export const STAFF_LATER = { leadMinutes: 60, maxDays: 7, firstHour: 6, lastHour: 20 } as const;

export const staffBookingBody = z.object({
  customerPhone: ghanaPhone,
  /** Needed when the phone is not a customer yet. */
  customerName: z.string().trim().min(2).max(80).optional(),
  pickup: pickedPlace,
  dropoff: pickedPlace,
  typeId: z.uuid(),
  goods: goodsKind,
  weight: weightBand,
  helpers: z.number().int().min(0).max(MAX_HELPERS),
  note: z.string().trim().max(300).optional(),
  /** A later pickup; left out for now. */
  pickupAt: z.iso.datetime().optional(),
  /** `auto`: nearby drivers get the offer. `manual`: staff pick the driver (ADispatch). */
  findDriver: z.enum(['auto', 'manual']),
  /** The price read to the caller. */
  priceVersion: z.string().max(64),
  total: z.number().min(0),
});
export type StaffBookingBody = z.infer<typeof staffBookingBody>;
