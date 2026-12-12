import { ukDate } from './dates.js';

describe('ukDate', () => {
  const sep = new Date('2027-09-30T10:00:00Z');

  it('writes September with three letters', () => {
    expect(ukDate(sep, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })).toBe(
      '30 Sep 2027',
    );
    expect(ukDate(sep, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })).toBe(
      'Thu 30 Sep',
    );
  });

  it('leaves other months and long names alone', () => {
    expect(
      ukDate(new Date('2026-12-14T00:00:00Z'), {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        timeZone: 'UTC',
      }),
    ).toBe('Mon 14 Dec');
    expect(ukDate(sep, { month: 'long', timeZone: 'UTC' })).toBe('September');
  });
});
