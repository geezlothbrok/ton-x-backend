/**
 * Reports (AReports, D-037), kept apart from the database so they can be tested alone.
 * Ghana time is UTC all year, so days are UTC dates.
 */
import { addDays, startOfDay } from '../money/ledger.rules.js';

export const PERIODS = ['today', 'week', 'month'] as const;
export type ReportPeriod = (typeof PERIODS)[number];

/** Today from midnight; the last 7 days and the last 30 days include today. */
export function periodRange(period: ReportPeriod, now = new Date()) {
  const back = period === 'today' ? 0 : period === 'week' ? 6 : 29;
  return { from: addDays(startOfDay(now), -back), to: now };
}

export const PERIOD_WORDS: Record<ReportPeriod, string> = {
  today: 'today',
  week: 'the last 7 days',
  month: 'the last 30 days',
};

/** The busiest routes shown. */
export const ROUTES_SHOWN = 5;

/**
 * The customer app's cancel reasons (CCancel, before and after a driver accepted) in staff
 * words. Wording for approval.
 */
export const CANCEL_WORDS: Record<string, string> = {
  driver_late: 'Waited too long',
  goods_not_ready: 'Goods not ready',
  wrong_truck: 'Wrong truck',
  asked_more_money: 'Driver asked for more money',
  plans_changed: 'Plans changed',
  wrong_time: 'Booked the wrong time',
  found_other: 'Found another way',
  price: 'Price too high',
  driver_cancelled: 'Driver cancelled first',
  account_deleted: 'Deleted their account',
  // Staff cancelled it for the customer from the trip page (D-053 follow-up).
  by_staff: 'Cancelled by our team',
  other: 'Something else',
};
export const NO_REASON = 'No reason given';

export const reasonLabel = (code: string | null) =>
  code === null ? NO_REASON : (CANCEL_WORDS[code] ?? CANCEL_WORDS.other);

/** Counts per reason code → counts per label (unknown codes join "Something else"), most first. */
export function cancelReasons(rows: readonly { code: string | null; count: number }[]) {
  const byLabel = new Map<string, number>();
  for (const r of rows) {
    if (r.count <= 0) continue;
    const label = reasonLabel(r.code);
    byLabel.set(label, (byLabel.get(label) ?? 0) + r.count);
  }
  return [...byLabel]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

export interface ReportData {
  period: ReportPeriod;
  byCategory: { label: string; bookings: number }[];
  cancelReasons: { reason: string; count: number }[];
  routes: { route: string; trips: number; averageFare: number; averageWaitMin: number }[];
}

/** The three sections as spreadsheet rows (AReports "Download report"). */
export function reportRows(r: ReportData): (string | number)[][] {
  return [
    ['Section', 'Name', 'Count', 'Average fare (GH₵)', 'Average wait (min)'],
    ...r.byCategory.map((c) => ['Bookings by truck category', c.label, c.bookings, '', '']),
    ...r.cancelReasons.map((c) => ['Why customers cancelled', c.reason, c.count, '', '']),
    ...r.routes.map((x) => ['Busiest routes', x.route, x.trips, x.averageFare, x.averageWaitMin]),
  ];
}
