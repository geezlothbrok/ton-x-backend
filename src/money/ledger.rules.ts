/**
 * The money rules for TON X fees (D-055), kept apart from the database so they can be
 * tested on their own. Ghana time is UTC all year, so a "day" is a UTC date.
 */

const DAY_MS = 86_400_000;

/** YYYY-MM-DD (UTC). */
export const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Midnight (UTC) of the day `d` falls on. */
export const startOfDay = (d: Date) =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** The Monday the week of `d` starts (the same day when `d` is a Monday). */
export function mondayOf(d: Date): Date {
  const day = startOfDay(d);
  return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY_MS);
}

/**
 * Fees for the week starting `monday` are due on the first `dueDay` (0 Sunday … 6 Saturday,
 * Settings "Driver fees due") after the week ends: the Monday after by default (D-055).
 */
export const dueOnFor = (monday: Date, dueDay = 1) =>
  new Date(monday.getTime() + (7 + ((dueDay + 6) % 7)) * DAY_MS);

export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);

/** Our fee on one trip (pesewas), as booked: a share of the fare before promos. */
export const feeP = (b: { subtotalP: number; feeBasisPoints: number }) =>
  Math.round((b.subtotalP * b.feeBasisPoints) / 10_000);

/**
 * What the driver owes TON X for one trip (pesewas). The driver collected the total, which
 * the promo already lowered, and TON X pays the promo (D-050): so the discount comes off
 * the fee. Below zero when the discount is bigger than the fee. Late cancel fees from the
 * customer's earlier trips were in the cash too, and are TON X's (D-096).
 */
export const owedP = (b: {
  subtotalP: number;
  feeBasisPoints: number;
  discountP: number;
  lateFeeP: number;
}) => feeP(b) - b.discountP + b.lateFeeP;

/** What the driver keeps from one trip (pesewas): the fare less our fee, plus waiting. */
export const keepP = (b: { subtotalP: number; feeBasisPoints: number; waitingFeeP: number }) =>
  b.subtotalP - feeP(b) + b.waitingFeeP;

/**
 * What the driver owes for one trip after staff lowered the fee ("Lower driver fee",
 * ARefund). The weekly statements count the lowering as its own line instead (it may land
 * on a later week when the trip's week was already paid), so this is for showing one trip.
 */
export const netOwedP = (b: {
  subtotalP: number;
  feeBasisPoints: number;
  discountP: number;
  lateFeeP: number;
  feeReliefP: number;
}) => owedP(b) - b.feeReliefP;

/** What the driver keeps from one trip, with any lower fee staff gave back. */
export const netKeepP = (b: {
  subtotalP: number;
  feeBasisPoints: number;
  waitingFeeP: number;
  feeReliefP: number;
}) => keepP(b) + b.feeReliefP;

/**
 * A weekly statement (pesewas): what its trips owe, plus any credit carried in, less the
 * lower fees counted on it.
 */
export const statementAmountP = (
  trips: readonly Parameters<typeof owedP>[0][],
  carriedP: number,
  reliefsP: number,
  /** Late cancel fees collected for this driver on other drivers' trips (D-096). */
  lateCreditsP = 0,
) => trips.reduce((sum, b) => sum + owedP(b), 0) + carriedP - reliefsP - lateCreditsP;

export type FeeStatus = 'to_check' | 'owing' | 'late' | 'received';

export interface StatementState {
  dueOn: Date;
  reportedAt: Date | null;
  receivedAt: Date | null;
  carriedIntoId: string | null;
}

/** Still open: nobody paid it, reported it or carried it into a later week. */
export const isOpen = (s: Omit<StatementState, 'dueOn'>) =>
  !s.reportedAt && !s.receivedAt && !s.carriedIntoId;

/** Late from the day after the due day, unless received or reported paid. */
export const isLate = (s: StatementState & { amountP: number }, now: Date) =>
  isOpen(s) && s.amountP > 0 && ymd(s.dueOn) < ymd(now);

/** AFees status: received, then to check (the driver said they paid), late, owing. */
export function feeStatusOf(s: StatementState, now: Date): FeeStatus {
  if (s.receivedAt) return 'received';
  if (s.reportedAt) return 'to_check';
  return ymd(s.dueOn) < ymd(now) ? 'late' : 'owing';
}

/** "TXD-0311": the reference the driver puts on the MoMo payment. */
export const feeReference = (n: number) => `TXD-${String(n).padStart(4, '0')}`;

/** The statement number in "TXD-0311", or null. */
export function feeNumberOf(ref: string): number | null {
  const m = /^TXD-(\d{1,9})$/i.exec(ref.trim());
  return m ? Number(m[1]) : null;
}

/** A MoMo transaction ID, as on the MoMo text: letters and numbers. */
export const MOMO_ID = /^[A-Za-z0-9]{6,20}$/;

export type PaymentStatus = 'both' | 'driver_only' | 'not_paid' | 'checked';

/**
 * APayments status of a delivered trip: staff checked it, the driver said the customer did
 * not pay (and the trip is not completed), both said paid, or only the driver.
 * Null while the trip waits for the driver's "I have the cash".
 */
export function paymentStatusOf(b: {
  completedAt: Date | null;
  customerPaidAt: Date | null;
  cashCheckedAt: Date | null;
  noPay: boolean;
}): PaymentStatus | null {
  if (b.cashCheckedAt) return 'checked';
  if (b.completedAt) return b.customerPaidAt ? 'both' : 'driver_only';
  return b.noPay ? 'not_paid' : null;
}

/** Automatic reminders start at this hour, Ghana time (UTC). */
export const AUTO_REMIND_HOUR = 9;

/**
 * Whether a fee still owed gets an automatic reminder today (D-086): the day before it is
 * due and on the day ("TON X fees are due"), then on days 1, 3 and 7 late and every 7 days
 * after ("Your TON X fees are late"). Null on other days.
 */
export function autoReminderFor(dueOn: Date, now: Date): { late: boolean } | null {
  const days = Math.round((Date.parse(ymd(now)) - Date.parse(ymd(dueOn))) / DAY_MS);
  if (days === -1 || days === 0) return { late: false };
  if (days === 1 || days === 3 || (days > 0 && days % 7 === 0)) return { late: true };
  return null;
}
