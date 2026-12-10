import {
  checkPoint,
  headingOf,
  kmhOf,
  nextMonday,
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

  it('finds the next Monday', () => {
    expect(nextMonday(new Date('2026-12-10T12:00:00Z'))).toBe('2026-12-14'); // Thursday
    expect(nextMonday(new Date('2026-12-14T08:00:00Z'))).toBe('2026-12-21'); // Monday
  });
});
