/**
 * Money changes on a trip (ARefund; D-029, D-032) and staff discounts (D-033), kept apart
 * from the database so they can be tested alone. Amounts are pesewas. The dashboard's
 * development mocks follow the same rules; the server is the one that decides.
 */
import type { AdjustmentKind, BookingStatus } from '../generated/prisma/client.js';
import { owedP } from '../money/ledger.rules.js';

export const ADJUSTMENT_KINDS = ['discount', 'lower_fee', 'cash_refund'] as const;

/**
 * Changes over GH₵ 500 wait for a second staff member (ARefund, D-032). This is the starting
 * value; the server uses the saved Settings value (D-066 follow-up).
 */
export const SECOND_ADMIN_OVER_P = 50_000;

/**
 * "Most discount on one trip" (D-033, owner's answer): a Settings value from GH₵ 10 to 500,
 * starting at 500. This is the starting and highest value; the server uses the saved one
 * (SettingsService, D-037).
 */
export const MAX_DISCOUNT_P = 50_000;

/** The customer sees a discount's label; 40 letters at most (D-033). */
export const LABEL_MAX = 40;
export const REASON_MAX = 300;

export const ADJUSTMENT_LABEL: Record<AdjustmentKind, string> = {
  discount: 'Discount on next trip',
  lower_fee: 'Lower driver fee',
  cash_refund: 'Cash refund at office',
};

const CANCELLED: readonly BookingStatus[] = ['cancelled_by_customer', 'cancelled_by_driver'];
/** The admin "Delivered" statuses: a cash refund and a lower fee need a finished trip. */
const DELIVERED: readonly BookingStatus[] = ['delivered', 'completed', 'disputed'];

export const isCancelled = (s: BookingStatus) => CANCELLED.includes(s);

/** One change already on the trip (done or waiting), for the limits. */
export interface HeldChange {
  kind: AdjustmentKind;
  amountP: number;
  status: 'done' | 'waiting_approval' | 'declined';
}

export interface TripMoney {
  status: BookingStatus;
  subtotalP: number;
  totalP: number;
  discountP: number;
  feeBasisPoints: number;
  /** Lower driver fees already made (done). */
  feeReliefP: number;
}

/**
 * The most each kind of change can be on this trip (D-029), after the changes already on it
 * (done or waiting; declined ones count for nothing):
 * - a discount on the next trip: up to the fare, and up to what is left of the most off one
 *   trip after the customer's other discounts (given, or waiting for approval);
 * - a lower driver fee: on a delivered trip, up to what the driver still owes for it;
 * - a cash refund: on a delivered trip, up to the cash paid.
 * Nothing on a cancelled trip. A trip closed as not paid (DISPUTED) carries no driver fee
 * and no cash was paid, so it has neither a fee to lower nor cash to refund.
 */
export function limitsP(
  b: TripMoney,
  held: readonly HeldChange[],
  customerDiscountsP: number,
  maxDiscountP = MAX_DISCOUNT_P,
): Record<AdjustmentKind, number> {
  if (isCancelled(b.status)) return { discount: 0, lower_fee: 0, cash_refund: 0 };
  const waiting = (k: AdjustmentKind) =>
    held
      .filter((h) => h.kind === k && h.status === 'waiting_approval')
      .reduce((s, h) => s + h.amountP, 0);
  const kept = (k: AdjustmentKind) =>
    held.filter((h) => h.kind === k && h.status !== 'declined').reduce((s, h) => s + h.amountP, 0);
  const delivered = DELIVERED.includes(b.status) && b.status !== 'disputed';
  return {
    discount: Math.max(
      0,
      Math.min(b.subtotalP - kept('discount'), maxDiscountP - customerDiscountsP),
    ),
    // Our fee only: late cancel fees in the cash are not ours to lower (D-096).
    lower_fee: delivered
      ? Math.max(0, owedP({ ...b, lateFeeP: 0 }) - b.feeReliefP - waiting('lower_fee'))
      : 0,
    cash_refund: delivered ? Math.max(0, b.totalP - kept('cash_refund')) : 0,
  };
}

/**
 * Over the Settings limit (GH₵ 500 to start) it waits for a second staff member and changes
 * nothing until then. With a limit of 0 every change waits.
 */
export const needsSecondAdmin = (amountP: number, overP = SECOND_ADMIN_OVER_P) => amountP > overP;

/** A cedi amount above zero with at most 2 decimals, as pesewas; null when it is not one. */
export function amountP(cedis: number): number | null {
  if (!Number.isFinite(cedis) || cedis <= 0) return null;
  const p = Math.round(cedis * 100);
  return Math.abs(cedis * 100 - p) < 1e-6 ? p : null;
}

/**
 * Who may decide a waiting change: the error to answer, or null. Deciding twice is refused
 * first (409), then the person who asked (403), as for campaigns (D-062).
 */
export function decideRefusal(
  a: { status: HeldChange['status']; requestedById: string },
  staffId: string,
): { status: 403 | 409; code: 'ALREADY_DECIDED' | 'SAME_PERSON' } | null {
  if (a.status !== 'waiting_approval') return { status: 409, code: 'ALREADY_DECIDED' };
  if (a.requestedById === staffId) return { status: 403, code: 'SAME_PERSON' };
  return null;
}

/**
 * The label the customer sees for a discount made from a trip: the reason (the form says the
 * customer sees it), cut to 40 letters.
 */
export function labelFromReason(reason: string): string {
  const r = reason.trim().replace(/\s+/g, ' ');
  return r.length <= LABEL_MAX ? r : `${r.slice(0, LABEL_MAX - 1).trimEnd()}…`;
}

/**
 * What the customer's open discounts take off a booking: all of them together, up to the
 * fare, so the total never goes below zero. Any part over the fare is not kept (each
 * discount is used once).
 */
export const discountOnP = (openP: readonly number[], subtotalP: number) =>
  Math.max(
    0,
    Math.min(
      openP.reduce((s, p) => s + p, 0),
      subtotalP,
    ),
  );

/** "Sorry for the late truck", or "2 discounts" (D-033's "Off next trip" note). */
export const discountsLabel = (labels: readonly string[]) =>
  labels.length === 1 ? labels[0] : `${labels.length} discounts`;

/** "GH₵ 50" or "GH₵ 12.50", for event lines and the audit log. */
export function cedisWords(p: number): string {
  const c = p / 100;
  return `GH₵ ${c.toLocaleString('en-GB', {
    minimumFractionDigits: Number.isInteger(c) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

/** "What happened" words for a change made at once (wording for approval). */
export const ADJUSTMENT_DONE_WORDS: Record<AdjustmentKind, string> = {
  discount: 'gave a discount on the next trip of',
  lower_fee: 'lowered the driver fee by',
  cash_refund: 'set a cash refund at the office of',
};
