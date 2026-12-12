import { ukDate } from '../common/dates.js';

/**
 * Occasion dates (Spec §24 B, D-062). Each occasion has a date rule; this works out the
 * date it falls on in a given year, and how sure that date is:
 *
 * - `confirmed`: a fixed date in the law or the calendar (Christmas, Independence Day), or a
 *   date staff confirmed.
 * - `estimated`: worked out, but the real day may move: Islamic dates depend on the moon
 *   being seen; many festivals usually fall on a set weekday but the traditional council
 *   announces the day each year.
 * - `to_announce`: only the usual months are known; staff enter the day when it is announced.
 *
 * Ghana is on UTC all year (Africa/Accra, no daylight saving), so a calendar day is the
 * same in Accra and in UTC, and dates are kept as `YYYY-MM-DD`.
 */

export type DateRuleKind = 'fixed' | 'easter' | 'nth_weekday' | 'islamic' | 'months' | 'announced';
export type DateConfidence = 'confirmed' | 'estimated' | 'to_announce';

export interface DateRule {
  kind: DateRuleKind;
  /** fixed, nth_weekday: 1–12. months: the first usual month. */
  month?: number | null;
  /** fixed: 1–31. islamic: day of the Islamic month. */
  day?: number | null;
  /** easter: days after Easter Sunday (Good Friday −2). nth_weekday: days after the weekday found (Black Friday +1). */
  offsetDays?: number | null;
  /** nth_weekday: 0 Sunday … 6 Saturday. */
  weekday?: number | null;
  /** nth_weekday: 1–4, or −1 for the last one in the month. */
  nth?: number | null;
  /** islamic: 1 Muharram … 9 Ramadan, 10 Shawwal, 12 Dhu al-Hijjah. */
  islamicMonth?: number | null;
  /** months: the last usual month (may be the same as `month`). */
  endMonth?: number | null;
  /** How many days it lasts (1 for a single day). Ramadan is 30 (an estimate). */
  lengthDays?: number | null;
  /** fixed, nth_weekday: whether the worked-out date is sure, or only usual. */
  usual?: boolean | null;
}

export interface Occurrence {
  startsOn: string;
  endsOn: string;
  confidence: DateConfidence;
  /** months / announced: the window staff should look in. */
  window?: { from: string; to: string };
  /** A national holiday on a Saturday or Sunday: the Monday after, if announced as the day off. */
  observedOn?: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const ymd = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const lastDayOf = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** Easter Sunday (Western churches), anonymous Gregorian algorithm. */
export function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(year, month, day);
}

/** The nth weekday of a month (nth −1: the last one). */
export function nthWeekday(year: number, month: number, weekday: number, nth: number): Date {
  if (nth === -1) {
    const last = utc(year, month, lastDayOf(year, month));
    return addDays(last, -((last.getUTCDay() - weekday + 7) % 7));
  }
  const first = utc(year, month, 1);
  return addDays(first, ((weekday - first.getUTCDay() + 7) % 7) + (nth - 1) * 7);
}

/**
 * A day of the tabular (arithmetic) Islamic calendar as a Gregorian date. The real day
 * depends on the moon being seen and is often a day later (rarely earlier), so callers mark
 * it `estimated` and staff confirm it.
 */
export function islamicToGregorian(hYear: number, hMonth: number, hDay: number): Date {
  const jd =
    hDay +
    Math.ceil(29.5 * (hMonth - 1)) +
    (hYear - 1) * 354 +
    Math.floor((3 + 11 * hYear) / 30) +
    1948439.5 -
    1;
  // Julian day (at midnight UTC, .5) to a Unix time.
  return new Date(Math.round((jd - 2440587.5) * 86_400_000));
}

/** The Islamic year in progress at the start of a Gregorian year (rough, then checked). */
const hijriYearAround = (gYear: number) => Math.floor((gYear - 622) * (33 / 32));

/** Every date of an Islamic day that falls in the Gregorian year (usually one, sometimes two). */
export function islamicDatesIn(gYear: number, hMonth: number, hDay: number): Date[] {
  const out: Date[] = [];
  const h = hijriYearAround(gYear);
  for (let y = h - 1; y <= h + 2; y++) {
    const d = islamicToGregorian(y, hMonth, hDay);
    if (d.getUTCFullYear() === gYear) out.push(d);
  }
  return out;
}

/** National holidays that fall on a weekend are usually given on the Monday after (by announcement). */
const observedFor = (d: Date): string | undefined => {
  const wd = d.getUTCDay();
  if (wd === 6) return ymd(addDays(d, 2));
  if (wd === 0) return ymd(addDays(d, 1));
  return undefined;
};

/**
 * Where an occasion falls in a year, by its rule. Empty when the rule gives no date that
 * year (an announced festival with no window). An Islamic day can fall twice in one year.
 */
export function occurrencesIn(
  rule: DateRule,
  year: number,
  opts: { publicHoliday?: boolean } = {},
): Occurrence[] {
  const len = Math.max(1, rule.lengthDays ?? 1);
  const span = (start: Date, confidence: DateConfidence): Occurrence => ({
    startsOn: ymd(start),
    endsOn: ymd(addDays(start, len - 1)),
    confidence,
    ...(opts.publicHoliday && observedFor(start) && { observedOn: observedFor(start) }),
  });
  switch (rule.kind) {
    case 'fixed': {
      const { month, day } = rule;
      if (!month || !day || day > lastDayOf(year, month)) return [];
      return [span(utc(year, month, day), rule.usual ? 'estimated' : 'confirmed')];
    }
    case 'easter':
      // Movable, but fixed by a known rule: no announcement needed.
      return [span(addDays(easterSunday(year), rule.offsetDays ?? 0), 'confirmed')];
    case 'nth_weekday': {
      const { month, weekday, nth } = rule;
      if (!month || weekday == null || !nth) return [];
      const d = addDays(nthWeekday(year, month, weekday, nth), rule.offsetDays ?? 0);
      return [span(d, rule.usual ? 'estimated' : 'confirmed')];
    }
    case 'islamic': {
      if (!rule.islamicMonth || !rule.day) return [];
      return islamicDatesIn(year, rule.islamicMonth, rule.day).map((d) => span(d, 'estimated'));
    }
    case 'months': {
      const from = rule.month;
      const to = rule.endMonth ?? rule.month;
      if (!from || !to) return [];
      const start = `${year}-${pad(from)}-01`;
      const end = `${year}-${pad(to)}-${pad(lastDayOf(year, to))}`;
      return [
        {
          startsOn: start,
          endsOn: end,
          confidence: 'to_announce',
          window: { from: start, to: end },
        },
      ];
    }
    case 'announced':
      return [];
  }
}

/** Whether a rule needs staff to confirm the day each year before a campaign is scheduled on it. */
export const needsConfirming = (rule: DateRule) =>
  rule.kind === 'islamic' || rule.kind === 'months' || rule.kind === 'announced' || !!rule.usual;

/** "Fri 4 Dec" in Ghana time. */
export const dayWords = (isoDay: string) =>
  ukDate(new Date(`${isoDay}T00:00:00Z`), {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'Africa/Accra',
  });
