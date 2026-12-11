import type { Prisma } from '../generated/prisma/client.js';

/**
 * The driver's score (DScore), with the same figures the earnings card, the admin driver
 * page and admin dispatch show. Every figure comes from recorded trips, ratings and offers;
 * a figure with nothing to count is null (the app shows a dash), never a made-up number.
 */

/** Ratings that count: a review a moderator hid leaves the score (D-060). */
export const COUNTED_RATING = {
  review: { not: 'hidden' },
} as const satisfies Prisma.RatingWhereInput;

/** The same rule in SQL, for raw queries on `ratings r`. */
export const COUNTED_RATING_SQL = `r.review <> 'hidden'`;

/** "Loads accepted" looks at offers sent in the last 30 days, as admin dispatch does. */
export const ACCEPT_WINDOW_DAYS = 30;

/**
 * The praise chips customers can pick (CRate, D-018): only these are counted, so text a
 * changed app sends is never shown to the driver.
 */
export const LIKED_TAGS = ['Careful with goods', 'On time', 'Polite', 'Clean truck'] as const;
/** "What customers liked" shows the three most picked (DScore). */
export const LIKED_SHOWN = 3;

/**
 * "Stay above 4.5 to get loads first" (DScore): dispatch offers loads nearest first and does
 * not put higher-rated drivers first (D-051), so the server sends null and the app leaves
 * the line out. Set a number here only when dispatch uses it.
 */
export const PRIORITY_ABOVE: number | null = null;

/** Whole per cent; null when there is nothing to count. */
export const pct = (part: number, whole: number) =>
  whole <= 0 ? null : Math.round((part / whole) * 100);

/** Average stars to one decimal; null when nobody has rated the driver yet. */
export const scoreOf = (avg: number | null) => (avg === null ? null : Math.round(avg * 10) / 10);

/** "Trips completed": completed out of completed and cancelled by the driver. */
export const completedPctOf = (completed: number, cancelledByDriver: number) =>
  pct(completed, completed + cancelledByDriver);

/**
 * "Loads accepted": offers accepted out of offers answered or left to run out (declined
 * and expired count against it; offers withdrawn because the load went elsewhere do not).
 */
export function acceptedPctOf(offers: { status: string; count: number }[]): number | null {
  const counted = offers.filter((o) => ['accepted', 'declined', 'expired'].includes(o.status));
  const all = counted.reduce((n, o) => n + o.count, 0);
  const yes = counted.filter((o) => o.status === 'accepted').reduce((n, o) => n + o.count, 0);
  return pct(yes, all);
}

/** "What customers liked": the known chips, most picked first, at most three, none at 0. */
export function likedOf(counts: { label: string; count: number }[], max = LIKED_SHOWN) {
  const order = (label: string) => LIKED_TAGS.indexOf(label as (typeof LIKED_TAGS)[number]);
  return counts
    .filter((c) => c.count > 0 && order(c.label) >= 0)
    .sort((a, b) => b.count - a.count || order(a.label) - order(b.label))
    .slice(0, max)
    .map((c) => ({ label: c.label, count: c.count }));
}
