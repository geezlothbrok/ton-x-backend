import { describe, expect, it } from 'vitest';
import { journeyTypesOf, verdictsByType, whyNot, type Candidate, type Journey } from './journey.js';

/** A working short-distance truck: 150 km, local and between towns, checked by an admin. */
const truck = (over: Partial<Candidate> = {}): Candidate => ({
  vehicleId: 'v1',
  truckTypeId: 'bongo',
  driverActive: true,
  papersEnded: false,
  retired: false,
  verified: true,
  truckMaxKm: 150,
  maxLoadKg: 1200,
  cargoTypes: ['general', 'building'],
  driverMaxKm: null,
  driverMaxHours: 8,
  journeyTypes: ['local', 'intercity'],
  longTrips: true,
  ...over,
});
const trip = (km: number, min = Math.round(km * 1.77), over: Partial<Journey> = {}): Journey => ({
  distanceKm: km,
  durationMin: min,
  ...over,
});

describe('journey eligibility (Spec §18 H)', () => {
  it('a short journey with a short-distance truck', () => {
    expect(whyNot(truck(), trip(31))).toBeNull();
  });

  it('a long journey with a short-distance truck', () => {
    expect(whyNot(truck(), trip(250, 270))).toBe('truck_distance');
  });

  it('a long journey with a suitable heavy-duty truck', () => {
    const heavy = truck({ truckMaxKm: 900, maxLoadKg: 20_000, driverMaxHours: 12 });
    expect(whyNot(heavy, trip(270, 300))).toBeNull();
  });

  it('a driver who switched long trips off', () => {
    expect(whyNot(truck({ longTrips: false }), trip(120, 200))).toBe('long_trips_off');
    expect(whyNot(truck({ longTrips: false }), trip(90))).toBeNull();
  });

  it('a declaration nobody has checked counts only up to 100 km', () => {
    expect(whyNot(truck({ verified: false }), trip(90))).toBeNull();
    expect(whyNot(truck({ verified: false }), trip(140, 240))).toBe('unverified_distance');
  });

  it('goods or weight the truck cannot carry', () => {
    expect(whyNot(truck(), trip(20, 40, { cargo: 'cold' }))).toBe('cargo');
    expect(whyNot(truck(), trip(20, 40, { minLoadKg: 5000 }))).toBe('weight');
  });

  it("the driver's own limit is not the truck's (§18 A)", () => {
    const c = truck({ truckMaxKm: 700, driverMaxKm: 300, driverMaxHours: 12 });
    expect(whyNot(c, trip(250, 400))).toBeNull();
    expect(whyNot(c, trip(320, 560))).toBe('driver_distance');
  });

  it("the truck's state comes before old capabilities (§18 G)", () => {
    expect(whyNot(truck({ driverActive: false }), trip(10))).toBe('driver_inactive');
    expect(whyNot(truck({ papersEnded: true }), trip(10))).toBe('papers_ended');
    expect(whyNot(truck({ retired: true }), trip(10))).toBe('retired');
  });

  it('kinds of journey from distance and time', () => {
    expect(journeyTypesOf(trip(31))).toEqual(['local']);
    expect(journeyTypesOf(trip(80))).toEqual(['intercity']);
    expect(journeyTypesOf(trip(600, 11 * 60))).toEqual(['intercity', 'overnight']);
    expect(whyNot(truck({ truckMaxKm: null, driverMaxHours: 14 }), trip(600, 11 * 60))).toBe(
      'journey_type',
    );
  });

  it('a type is bookable when one of its trucks can go, else says what to change', () => {
    const list = [truck(), truck({ vehicleId: 'v2', truckMaxKm: 600, driverMaxHours: 12 })];
    expect(verdictsByType(['bongo'], list, trip(250, 300)).bongo).toEqual({
      eligible: true,
      trucks: 1,
    });
    expect(verdictsByType(['bongo'], list, trip(700, 300)).bongo).toEqual({
      eligible: false,
      reason: 'too_far',
      trucks: 0,
    });
    expect(verdictsByType(['bongo', 'rhino'], list, trip(10)).rhino).toEqual({
      eligible: false,
      reason: 'none',
      trucks: 0,
    });
    const off = [truck({ driverActive: false })];
    expect(verdictsByType(['bongo'], off, trip(10)).bongo?.reason).toBe('none');
  });
});
