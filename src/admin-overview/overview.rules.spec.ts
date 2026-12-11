import { averageMinutes, byHour, daysSince, minutesSince } from './overview.rules.js';

const NOW = new Date('2026-12-11T15:00:00Z');

describe('overview rules (D-028)', () => {
  it('shows bookings by hour from 6 AM to at least 5 PM', () => {
    const hours = byHour(new Map([[9, 4]]));
    expect(hours[0]).toEqual({ hour: 6, bookings: 0 });
    expect(hours.at(-1)).toEqual({ hour: 17, bookings: 0 });
    expect(hours).toHaveLength(12);
    expect(hours.find((h) => h.hour === 9)).toEqual({ hour: 9, bookings: 4 });
  });

  it('runs on to the last hour with bookings, and leaves out the hours before 6 AM', () => {
    const hours = byHour(
      new Map([
        [3, 2],
        [21, 1],
        [22, 0],
      ]),
    );
    expect(hours.at(-1)).toEqual({ hour: 21, bookings: 1 });
    expect(hours.some((h) => h.hour < 6)).toBe(false);
  });

  it('averages waits to whole minutes, 0 with none', () => {
    expect(averageMinutes([10 * 60_000, 15 * 60_000])).toBe(13);
    expect(averageMinutes([])).toBe(0);
  });

  it('counts whole days and minutes since, 0 when nothing waits', () => {
    expect(daysSince(new Date('2026-12-08T16:00:00Z'), NOW)).toBe(2);
    expect(daysSince(null, NOW)).toBe(0);
    expect(minutesSince(new Date('2026-12-11T14:47:30Z'), NOW)).toBe(12);
    expect(minutesSince(null, NOW)).toBe(0);
  });
});
