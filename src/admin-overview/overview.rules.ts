/**
 * The admin overview's arithmetic (AOverview "Today", D-028), kept apart from the database
 * so it can be tested alone. Ghana time is UTC all year, so "today" is a UTC date.
 */

/** "Bookings by hour" starts at 6 AM … */
export const FIRST_HOUR = 6;
/** … and runs at least to 5 PM, or to the last hour with bookings (D-028). */
export const LAST_HOUR_AT_LEAST = 17;

/**
 * The pickup wait the team aims for (AOverview "Target is 15 min"). The figure is the
 * design's; there is no setting for it yet. For approval.
 */
export const PICKUP_TARGET_MIN = 15;

/** Bookings per hour from 6 AM; bookings made before 6 AM count in the day's total only. */
export function byHour(counts: ReadonlyMap<number, number>) {
  let last = LAST_HOUR_AT_LEAST;
  for (const [hour, n] of counts) if (n > 0 && hour > last) last = hour;
  return Array.from({ length: last - FIRST_HOUR + 1 }, (_, i) => ({
    hour: FIRST_HOUR + i,
    bookings: counts.get(FIRST_HOUR + i) ?? 0,
  }));
}

/** Whole minutes on average, 0 when there is nothing to average. */
export function averageMinutes(waitsMs: readonly number[]): number {
  if (!waitsMs.length) return 0;
  return Math.round(waitsMs.reduce((a, b) => a + b, 0) / waitsMs.length / 60_000);
}

/** Whole days since `since`, 0 when nothing is waiting. */
export const daysSince = (since: Date | null, now = new Date()) =>
  since ? Math.max(0, Math.floor((now.getTime() - since.getTime()) / 86_400_000)) : 0;

/** Whole minutes since `since`, 0 when nothing is waiting. */
export const minutesSince = (since: Date | null, now = new Date()) =>
  since ? Math.max(0, Math.floor((now.getTime() - since.getTime()) / 60_000)) : 0;
