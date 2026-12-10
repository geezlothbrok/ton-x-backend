import type { CargoType, JourneyType } from '../generated/prisma/client.js';

/**
 * Journey eligibility (Spec §18, D-050): pure rules, so they can be tested without a
 * database. Each rule looks at one truck with its driver and answers why it cannot take
 * the journey, or nothing. New rules (inspections, road limits, being online) are added
 * to RULES without touching bookings.
 */

/** Over this, a trip is "long" (the driver setting "Long trips: show loads over 100 km"). */
export const LONG_TRIP_KM = 100;
/** Up to this, a journey is local; further is between towns. */
export const LOCAL_KM = 50;
/** A declaration nobody has checked counts only up to this distance (§18 E, G). */
export const UNVERIFIED_MAX_KM = LONG_TRIP_KM;
/** Driving longer than this is an overnight journey; longer than a day, several days. */
const OVERNIGHT_MIN = 10 * 60;
const MULTIDAY_MIN = 24 * 60;

/** What the customer asked for. Goods are unknown on early quotes (before CGoods). */
export interface Journey {
  distanceKm: number;
  durationMin: number;
  cargo?: CargoType;
  /** The lightest the load can be for its weight band, in kg. */
  minLoadKg?: number;
}

/** One truck and its driver, as the rules need them. */
export interface Candidate {
  vehicleId: string;
  truckTypeId: string;
  /** Approved, not blocked as a driver, account not deleted. */
  driverActive: boolean;
  /** A licence, roadworthy or insurance end date has passed. */
  papersEnded: boolean;
  retired: boolean;
  /** An admin checked the truck's capabilities (§18 E). */
  verified: boolean;
  truckMaxKm: number | null;
  maxLoadKg: number;
  cargoTypes: CargoType[];
  driverMaxKm: number | null;
  driverMaxHours: number | null;
  journeyTypes: JourneyType[];
  longTrips: boolean;
}

/** Why one truck cannot take a journey (kept on the server; customers see `PublicReason`). */
export type Reason =
  | 'driver_inactive'
  | 'papers_ended'
  | 'retired'
  | 'truck_distance'
  | 'unverified_distance'
  | 'driver_distance'
  | 'long_trips_off'
  | 'duration'
  | 'journey_type'
  | 'cargo'
  | 'weight';

/** What the customer is told (§18 C: no verification or security details). */
export type PublicReason = 'too_far' | 'goods' | 'too_heavy' | 'none';

/** The kinds of journey a trip is (§18 A 3). Between regions needs region data (later). */
export function journeyTypesOf(j: Journey): JourneyType[] {
  const types: JourneyType[] = [j.distanceKm <= LOCAL_KM ? 'local' : 'intercity'];
  if (j.durationMin > MULTIDAY_MIN) types.push('multiday');
  else if (j.durationMin > OVERNIGHT_MIN) types.push('overnight');
  return types;
}

type Rule = (c: Candidate, j: Journey) => Reason | null;

/** In order: the truck's state first, then its limits, then the driver's wishes. */
const RULES: Rule[] = [
  (c) => (c.driverActive ? null : 'driver_inactive'),
  (c) => (c.retired ? 'retired' : null),
  (c) => (c.papersEnded ? 'papers_ended' : null),
  (c, j) => (c.truckMaxKm !== null && j.distanceKm > c.truckMaxKm ? 'truck_distance' : null),
  (c, j) => (!c.verified && j.distanceKm > UNVERIFIED_MAX_KM ? 'unverified_distance' : null),
  (c, j) => (j.cargo && !c.cargoTypes.includes(j.cargo) ? 'cargo' : null),
  (c, j) => (j.minLoadKg !== undefined && c.maxLoadKg < j.minLoadKg ? 'weight' : null),
  (c, j) => (c.driverMaxKm !== null && j.distanceKm > c.driverMaxKm ? 'driver_distance' : null),
  (c, j) => (!c.longTrips && j.distanceKm > LONG_TRIP_KM ? 'long_trips_off' : null),
  (c, j) =>
    c.driverMaxHours !== null && j.durationMin > c.driverMaxHours * 60 ? 'duration' : null,
  (c, j) => (journeyTypesOf(j).every((t) => c.journeyTypes.includes(t)) ? null : 'journey_type'),
];

/** The first reason this truck cannot take the journey, or null if it can. */
export function whyNot(c: Candidate, j: Journey): Reason | null {
  for (const rule of RULES) {
    const r = rule(c, j);
    if (r) return r;
  }
  return null;
}

const PUBLIC: Record<Reason, PublicReason> = {
  driver_inactive: 'none',
  papers_ended: 'none',
  retired: 'none',
  truck_distance: 'too_far',
  unverified_distance: 'too_far',
  driver_distance: 'too_far',
  long_trips_off: 'too_far',
  duration: 'too_far',
  journey_type: 'too_far',
  cargo: 'goods',
  weight: 'too_heavy',
};

export interface TypeVerdict {
  eligible: boolean;
  /** Set when not eligible. */
  reason?: PublicReason;
  /** Trucks of this type that can take it. */
  trucks: number;
}

/**
 * One verdict per truck type: eligible when at least one of its trucks can take the
 * journey. Otherwise the reason most of its trucks fail on, so the customer knows what
 * to change ("none" when there are no working trucks of the type at all).
 */
export function verdictsByType(
  typeIds: string[],
  candidates: Candidate[],
  j: Journey,
): Record<string, TypeVerdict> {
  const out: Record<string, TypeVerdict> = {};
  for (const id of typeIds) {
    const counts = new Map<PublicReason, number>();
    let trucks = 0;
    for (const c of candidates) {
      if (c.truckTypeId !== id) continue;
      const r = whyNot(c, j);
      if (!r) trucks++;
      else {
        const p = PUBLIC[r];
        if (p !== 'none') counts.set(p, (counts.get(p) ?? 0) + 1);
      }
    }
    if (trucks > 0) out[id] = { eligible: true, trucks };
    else {
      const order: PublicReason[] = ['too_far', 'too_heavy', 'goods'];
      const best = order.reduce<PublicReason | undefined>(
        (a, r) => ((counts.get(r) ?? 0) > (a ? (counts.get(a) ?? 0) : 0) ? r : a),
        undefined,
      );
      out[id] = { eligible: false, reason: best ?? 'none', trucks: 0 };
    }
  }
  return out;
}

/** CGoods kinds → the goods a truck says it carries (§18 A 7). */
export const CARGO_OF = {
  'spare-parts': 'general',
  furniture: 'general',
  food: 'food',
  building: 'building',
  vehicle: 'vehicles',
  container: 'containers',
} as const satisfies Record<string, CargoType>;

/** CGoods weight bands → the lightest the load can be (kg). */
export const MIN_KG_OF = { 'under-1t': 0, '1-5t': 1000, 'over-5t': 5000 } as const;

export type GoodsKindName = keyof typeof CARGO_OF;
export type WeightName = keyof typeof MIN_KG_OF;
