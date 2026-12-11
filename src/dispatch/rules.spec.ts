import {
  checkPoint,
  headingFor,
  headingOf,
  kmhOf,
  phoneHeading,
  pickRadius,
  searchOver,
  searchProgress,
} from './rules.js';

const now = new Date('2026-12-10T12:00:00Z');
const at = (secondsAgo: number) => new Date(now.getTime() - secondsAgo * 1000).toISOString();
const kaneshie = { latitude: 5.5683, longitude: -0.2367 };

describe('driver position checks (Spec §6)', () => {
  it('accepts a precise, recent point in Ghana', () => {
    expect(checkPoint({ ...kaneshie, accuracy: 12, at: at(5) }, null, now)).toBeNull();
  });

  it('refuses imprecise, future, old and outside points', () => {
    expect(checkPoint({ ...kaneshie, accuracy: 250, at: at(5) }, null, now)).toBe('imprecise');
    expect(checkPoint({ ...kaneshie, accuracy: 10, at: at(-60) }, null, now)).toBe('future');
    expect(checkPoint({ ...kaneshie, accuracy: 10, at: at(900) }, null, now)).toBe('old');
    expect(
      checkPoint({ latitude: 51.5, longitude: -0.12, accuracy: 10, at: at(5) }, null, now),
    ).toBe('outside');
  });

  it('refuses a point older than the last accepted one', () => {
    const last = { ...kaneshie, at: new Date(at(10)) };
    expect(checkPoint({ ...kaneshie, accuracy: 10, at: at(20) }, last, now)).toBe('out_of_order');
  });

  it('refuses a jump faster than a truck can drive', () => {
    const last = { ...kaneshie, at: new Date(at(60)) };
    // Kaneshie to Tema (about 25 km) in one minute.
    const tema = { latitude: 5.6698, longitude: -0.0166 };
    expect(checkPoint({ ...tema, accuracy: 10, at: at(0) }, last, now)).toBe('jump');
  });

  it('accepts normal driving and small GPS wander', () => {
    const last = { ...kaneshie, at: new Date(at(60)) };
    // About 800 m in a minute (48 km/h).
    expect(
      checkPoint({ latitude: 5.5755, longitude: -0.2367, accuracy: 10, at: at(0) }, last, now),
    ).toBeNull();
    // 300 m in one second is wander, not a jump.
    expect(
      checkPoint({ latitude: 5.571, longitude: -0.2367, accuracy: 10, at: at(59) }, last, now),
    ).toBeNull();
  });

  it('does not judge speed after a long gap', () => {
    const last = { ...kaneshie, at: new Date(at(1200)) };
    const tema = { latitude: 5.6698, longitude: -0.0166 };
    expect(checkPoint({ ...tema, accuracy: 10, at: at(0) }, last, now)).toBeNull();
  });

  it('cleans heading and speed', () => {
    expect(headingOf(361.6)).toBe(2);
    expect(headingOf(-1)).toBeNull();
    expect(kmhOf(10)).toBe(36);
    expect(kmhOf(null)).toBeNull();
  });
});

describe('searches (D-049)', () => {
  it('uses 10 km first, then 25 km', () => {
    expect(pickRadius([['a'], ['a', 'b']])).toEqual({ radiusKm: 10, list: ['a'] });
    expect(pickRadius([[], ['b']])).toEqual({ radiusKm: 25, list: ['b'] });
    expect(pickRadius([[], []])).toEqual({ radiusKm: 25, list: [] });
  });

  it('ends a search for now after 5 drivers or its time, a later one at its time', () => {
    const later = new Date(now.getTime() + 600_000);
    expect(searchOver(5, later, now, false)).toBe(true);
    expect(searchOver(4, later, now, false)).toBe(false);
    expect(searchOver(9, later, now, true)).toBe(false);
    expect(searchOver(0, new Date(now.getTime() - 1), now, true)).toBe(true);
  });

  it('moves the progress bar by drivers asked or time, never full until the end', () => {
    const start = new Date(now.getTime() - 15_000);
    const ends = new Date(start.getTime() + 150_000);
    expect(searchProgress(0, start, ends, now)).toBe(0.1);
    expect(searchProgress(3, start, ends, now)).toBe(0.6);
    expect(searchProgress(5, start, ends, now)).toBe(0.95);
  });

  it('uses the radii from Settings when given', () => {
    expect(pickRadius([[], ['b']], [5, 40])).toEqual({ radiusKm: 40, list: ['b'] });
    expect(pickRadius([['a'], []], [5, 40])).toEqual({ radiusKm: 5, list: ['a'] });
  });
});

describe('the truck’s heading when the phone sends none (D-076)', () => {
  const p = (
    latitude: number,
    longitude: number,
    heading?: number | null,
    speed?: number | null,
  ) => ({
    latitude,
    longitude,
    accuracy: 10,
    at: at(0),
    heading,
    speed,
  });
  // About 100 m east of Kaneshie, and 10 m north.
  const east = { latitude: 5.5683, longitude: -0.2367 + 100 / 110_800 };
  const tenNorth = { latitude: 5.5683 + 10 / 111_320, longitude: -0.2367 };

  it('uses the phone’s heading when it knows it', () => {
    expect(phoneHeading({ heading: 87.6, speed: 8 })).toBe(88);
    // A real 0 (due north) while moving is kept.
    expect(phoneHeading({ heading: 0, speed: 5 })).toBe(0);
    expect(headingFor(p(east.latitude, east.longitude, 200, 6), kaneshie, 10)).toEqual({
      heading: 200,
      from: east,
    });
  });

  it('treats no heading, -1, or 0 without speed (or below walking pace) as unknown', () => {
    expect(phoneHeading({ heading: null, speed: 5 })).toBeNull();
    expect(phoneHeading({ heading: undefined })).toBeNull();
    expect(phoneHeading({ heading: -1, speed: 5 })).toBeNull();
    expect(phoneHeading({ heading: 0, speed: 0 })).toBeNull();
    expect(phoneHeading({ heading: 0, speed: null })).toBeNull();
    // The Android emulator sends a tiny speed with heading 0.
    expect(phoneHeading({ heading: 0, speed: 0.01 })).toBeNull();
    expect(headingFor(p(east.latitude, east.longitude, 0, 0.01), kaneshie, 10).heading).toBe(90);
  });

  it('works out the direction from where it was last worked out, after 15 m', () => {
    expect(headingFor(p(east.latitude, east.longitude, 0, 0), kaneshie, 300)).toEqual({
      heading: 90,
      from: east,
    });
    expect(headingFor(p(east.latitude, east.longitude, null), kaneshie, null).heading).toBe(90);
  });

  it('keeps the last heading for a move of 15 m or less, and measures on from the old place', () => {
    expect(headingFor(p(tenNorth.latitude, tenNorth.longitude), kaneshie, 270)).toEqual({
      heading: 270,
      from: kaneshie,
    });
    // Two small moves north add up: the second turns the truck north.
    const twentyNorth = { latitude: 5.5683 + 20 / 111_320, longitude: -0.2367 };
    expect(headingFor(p(twentyNorth.latitude, twentyNorth.longitude), kaneshie, 270)).toEqual({
      heading: 0,
      from: twentyNorth,
    });
  });

  it('has no heading at all until the truck moves, without a place to measure from', () => {
    expect(headingFor(p(5.5683, -0.2367), null, null)).toEqual({ heading: null, from: kaneshie });
  });
});
