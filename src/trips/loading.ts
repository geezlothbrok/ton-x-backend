/** Rules of the trip that apps and server share (D-053). */

/** "I have arrived" counts within this distance of the pin (Spec §6). */
export const ARRIVED_METRES = 150;
/** Wrong PINs before the loading PIN locks until support unlocks it. */
export const PIN_TRIES = 3;
/** A finished trip stays on the driver's phone ("You keep", rating) this long at most. */
export const DONE_SHOWN_MINUTES = 60;

export interface LoadingTimes {
  arrivedPickupAt: Date | null;
  loadingDoneAt: Date | null;
  loadedAt: Date | null;
}

/**
 * Free loading time and the waiting fee after it (Spec §19, D-053).
 *
 * The clock starts when the customer could see the truck had arrived: the arrival's time,
 * or when the server got it if it was sent later from the phone (a customer is never
 * charged for minutes they could not see). It stops when the customer says loading is
 * done or the driver starts the trip, whichever is first. Whole minutes past the free
 * time are charged; part of a minute is free.
 */
export function loadingClock(
  t: LoadingTimes,
  seenAt: Date | null,
  rules: { freeLoadingMin: number; waitingPerMinP: number },
  now = new Date(),
) {
  if (!t.arrivedPickupAt) return null;
  const from = seenAt && seenAt > t.arrivedPickupAt ? seenAt : t.arrivedPickupAt;
  const freeEndsAt = new Date(from.getTime() + rules.freeLoadingMin * 60_000);
  const stops = [t.loadingDoneAt, t.loadedAt].filter((d): d is Date => d !== null);
  const stop = stops.length ? new Date(Math.min(...stops.map((d) => d.getTime()))) : now;
  const paidMin = Math.max(0, Math.floor((stop.getTime() - freeEndsAt.getTime()) / 60_000));
  return { freeEndsAt, paidMin, waitingP: paidMin * rules.waitingPerMinP };
}

/** Phone numbers and e-mail addresses in a review are held for a moderator (Spec §19 B). */
const PERSONAL_INFO = /(\+?\d[\d\s-]{7,}\d)|([^\s@]+@[^\s@]+\.[^\s@]+)/;

/** Why the server held a review, in its moderation history. */
export const HELD_REASON = 'Has a phone number or e-mail address';

/** The moderation history starts with "held" when the server held the review (D-060). */
export const heldHistory = (review: 'none' | 'published' | 'held') =>
  review === 'held' ? { create: { action: 'held' as const, reason: HELD_REASON } } : undefined;

export function reviewStateOf(comment: string) {
  const text = comment.trim();
  if (!text) return 'none' as const;
  return PERSONAL_INFO.test(text) ? ('held' as const) : ('published' as const);
}
