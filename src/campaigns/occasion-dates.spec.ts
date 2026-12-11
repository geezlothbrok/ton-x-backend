import {
  easterSunday,
  islamicDatesIn,
  needsConfirming,
  nthWeekday,
  occurrencesIn,
  ymd,
} from './occasion-dates.js';

const daysApart = (a: string, b: string) =>
  Math.abs(new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime()) /
  86_400_000;

describe('occasion dates (Spec §24 B, D-062)', () => {
  it('keeps fixed dates every year and marks them confirmed', () => {
    for (const year of [2026, 2027, 2028])
      expect(occurrencesIn({ kind: 'fixed', month: 3, day: 6 }, year)).toEqual([
        expect.objectContaining({
          startsOn: `${year}-03-06`,
          endsOn: `${year}-03-06`,
          confidence: 'confirmed',
        }),
      ]);
  });

  it('suggests the Monday after for a public holiday on a weekend, only when asked', () => {
    // 6 March 2027 is a Saturday; Christmas 2027 is a Saturday, Boxing Day a Sunday.
    expect(
      occurrencesIn({ kind: 'fixed', month: 3, day: 6 }, 2027, { publicHoliday: true })[0]
        ?.observedOn,
    ).toBe('2027-03-08');
    expect(
      occurrencesIn({ kind: 'fixed', month: 12, day: 26 }, 2027, { publicHoliday: true })[0]
        ?.observedOn,
    ).toBe('2027-12-27');
    expect(occurrencesIn({ kind: 'fixed', month: 3, day: 6 }, 2027)[0]?.observedOn).toBeUndefined();
    // A weekday holiday needs no other day.
    expect(
      occurrencesIn({ kind: 'fixed', month: 3, day: 6 }, 2026, { publicHoliday: true })[0]
        ?.observedOn,
    ).toBeUndefined();
  });

  it('works out Easter and the days around it', () => {
    expect(ymd(easterSunday(2026))).toBe('2026-04-05');
    expect(ymd(easterSunday(2027))).toBe('2027-03-28');
    expect(ymd(easterSunday(2025))).toBe('2025-04-20');
    expect(occurrencesIn({ kind: 'easter', offsetDays: -2 }, 2026)[0]?.startsOn).toBe('2026-04-03');
    expect(occurrencesIn({ kind: 'easter', offsetDays: 1 }, 2027)[0]?.startsOn).toBe('2027-03-29');
  });

  it('finds weekday rules such as Farmers’ Day, the first Friday of December', () => {
    expect(ymd(nthWeekday(2026, 12, 5, 1))).toBe('2026-12-04');
    expect(ymd(nthWeekday(2027, 12, 5, 1))).toBe('2027-12-03');
    // The last Monday of May 2026, and Black Friday (the day after the 4th Thursday of November).
    expect(ymd(nthWeekday(2026, 5, 1, -1))).toBe('2026-05-25');
    expect(
      occurrencesIn({ kind: 'nth_weekday', month: 11, weekday: 4, nth: 4, offsetDays: 1 }, 2026)[0]
        ?.startsOn,
    ).toBe('2026-11-27');
  });

  it('marks a festival’s usual weekday as an estimate that needs confirming', () => {
    const rule = { kind: 'nth_weekday', month: 9, weekday: 6, nth: 1, usual: true } as const;
    expect(occurrencesIn(rule, 2026)[0]).toMatchObject({
      startsOn: '2026-09-05',
      confidence: 'estimated',
    });
    expect(needsConfirming(rule)).toBe(true);
    expect(needsConfirming({ kind: 'fixed', month: 12, day: 25 })).toBe(false);
  });

  it('estimates Islamic dates within two days of the days kept in Ghana', () => {
    // Eid al-Fitr 2026 was kept on 20 March, Eid al-Adha on 27 May; Ramadan began 18/19 Feb.
    const fitr = occurrencesIn({ kind: 'islamic', islamicMonth: 10, day: 1 }, 2026);
    expect(fitr).toHaveLength(1);
    expect(fitr[0]?.confidence).toBe('estimated');
    expect(daysApart(fitr[0].startsOn, '2026-03-20')).toBeLessThanOrEqual(2);
    const adha = occurrencesIn({ kind: 'islamic', islamicMonth: 12, day: 10 }, 2026);
    expect(daysApart(adha[0].startsOn, '2026-05-27')).toBeLessThanOrEqual(2);
    const ramadan = occurrencesIn(
      { kind: 'islamic', islamicMonth: 9, day: 1, lengthDays: 30 },
      2026,
    );
    expect(daysApart(ramadan[0].startsOn, '2026-02-18')).toBeLessThanOrEqual(2);
    expect(daysApart(ramadan[0].endsOn, ramadan[0].startsOn)).toBe(29);
  });

  it('can find an Islamic day twice in one Gregorian year', () => {
    // The Islamic year is about 11 days shorter, so 1 Muharram fell twice in 2008.
    expect(islamicDatesIn(2008, 1, 1)).toHaveLength(2);
  });

  it('gives a window, not a day, for festivals the traditional council announces', () => {
    expect(occurrencesIn({ kind: 'months', month: 8, endMonth: 9 }, 2026)).toEqual([
      {
        startsOn: '2026-08-01',
        endsOn: '2026-09-30',
        confidence: 'to_announce',
        window: { from: '2026-08-01', to: '2026-09-30' },
      },
    ]);
    expect(occurrencesIn({ kind: 'announced' }, 2026)).toEqual([]);
  });

  it('skips a fixed date that does not exist that year', () => {
    expect(occurrencesIn({ kind: 'fixed', month: 2, day: 29 }, 2027)).toEqual([]);
    expect(occurrencesIn({ kind: 'fixed', month: 2, day: 29 }, 2028)).toHaveLength(1);
  });
});
