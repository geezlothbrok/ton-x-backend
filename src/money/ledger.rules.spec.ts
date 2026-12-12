import {
  autoReminderFor,
  dueOnFor,
  feeNumberOf,
  feeReference,
  feeStatusOf,
  isLate,
  keepP,
  mondayOf,
  netKeepP,
  netOwedP,
  owedP,
  paymentStatusOf,
  statementAmountP,
  ymd,
} from './ledger.rules.js';
import { csvCell, csvText } from '../common/csv.js';

const d = (iso: string) => new Date(iso);

describe('weeks (Ghana time = UTC)', () => {
  it('starts on Monday and is due the Monday after', () => {
    // 2026-12-10 is a Thursday.
    expect(ymd(mondayOf(d('2026-12-10T15:00:00Z')))).toBe('2026-12-07');
    expect(ymd(mondayOf(d('2026-12-07T00:00:00Z')))).toBe('2026-12-07');
    expect(ymd(mondayOf(d('2026-12-13T23:59:59Z')))).toBe('2026-12-07');
    expect(ymd(dueOnFor(mondayOf(d('2026-12-10T15:00:00Z'))))).toBe('2026-12-14');
  });

  it('is due on the first Settings weekday after the week ends', () => {
    const week = mondayOf(d('2026-12-10T15:00:00Z')); // Monday 7 December; ends Sunday 13
    expect(ymd(dueOnFor(week, 1))).toBe('2026-12-14'); // Monday
    expect(ymd(dueOnFor(week, 2))).toBe('2026-12-15'); // Tuesday
    expect(ymd(dueOnFor(week, 5))).toBe('2026-12-18'); // Friday
    expect(ymd(dueOnFor(week, 0))).toBe('2026-12-20'); // Sunday: a week after it ends
  });
});

describe('money per trip', () => {
  const trip = {
    subtotalP: 45_000,
    feeBasisPoints: 1500,
    discountP: 0,
    waitingFeeP: 0,
    lateFeeP: 0,
  };

  it('owes our fee and keeps the rest plus waiting', () => {
    expect(owedP(trip)).toBe(6750);
    expect(keepP(trip)).toBe(38_250);
    expect(keepP({ ...trip, waitingFeeP: 1000 })).toBe(39_250);
  });

  it('takes the promo off the fee, below zero when it is bigger', () => {
    expect(owedP({ ...trip, discountP: 5000 })).toBe(1750);
    expect(owedP({ ...trip, discountP: 10_000 })).toBe(-3250);
    // The driver keeps the same: TON X pays the promo (D-050).
    expect(keepP(trip)).toBe(38_250);
  });

  it('rounds the fee to the pesewa', () => {
    expect(owedP({ ...trip, subtotalP: 33_333 })).toBe(5000);
  });
  it('passes on a late cancel fee in the cash to TON X, not to the driver (D-096)', () => {
    const carrying = { ...trip, lateFeeP: 4000 };
    expect(owedP(carrying)).toBe(6750 + 4000);
    expect(keepP(carrying)).toBe(38_250);
    // What the driver keeps and owes adds up to the cash collected.
    expect(owedP(carrying) + keepP(carrying)).toBe(45_000 + 4000);
  });
});

describe('late cancel fees on the weekly statements (D-096)', () => {
  const t = { subtotalP: 45_000, feeBasisPoints: 1500, discountP: 0, lateFeeP: 0 };

  it('comes off the fees of the driver who came, once collected', () => {
    expect(statementAmountP([t], 0, 0, 4000)).toBe(6750 - 4000);
    // A week with only the credit is a credit, carried like any other.
    expect(statementAmountP([], 0, 0, 4000)).toBe(-4000);
  });
});

describe('fee status', () => {
  const s = {
    dueOn: d('2026-12-14'),
    reportedAt: null,
    receivedAt: null,
    carriedIntoId: null,
    amountP: 5000,
  };

  it('is owing up to and on the due Monday, late from the Tuesday', () => {
    expect(feeStatusOf(s, d('2026-12-14T23:00:00Z'))).toBe('owing');
    expect(isLate(s, d('2026-12-14T23:00:00Z'))).toBe(false);
    expect(feeStatusOf(s, d('2026-12-15T00:00:01Z'))).toBe('late');
    expect(isLate(s, d('2026-12-15T00:00:01Z'))).toBe(true);
  });

  it('is never late once reported, received, carried or at zero', () => {
    const tue = d('2026-12-15T09:00:00Z');
    expect(isLate({ ...s, reportedAt: tue }, tue)).toBe(false);
    expect(feeStatusOf({ ...s, reportedAt: tue }, tue)).toBe('to_check');
    expect(isLate({ ...s, receivedAt: tue }, tue)).toBe(false);
    expect(feeStatusOf({ ...s, reportedAt: tue, receivedAt: tue }, tue)).toBe('received');
    expect(isLate({ ...s, carriedIntoId: 'x' }, tue)).toBe(false);
    expect(isLate({ ...s, amountP: 0 }, tue)).toBe(false);
  });

  it('reads and writes the reference', () => {
    expect(feeReference(311)).toBe('TXD-0311');
    expect(feeReference(12345)).toBe('TXD-12345');
    expect(feeNumberOf('TXD-0311')).toBe(311);
    expect(feeNumberOf(' txd-7 ')).toBe(7);
    expect(feeNumberOf('TX-0311')).toBeNull();
  });
});

describe('payment status', () => {
  const at = d('2026-12-10T10:00:00Z');
  const base = { completedAt: null, customerPaidAt: null, cashCheckedAt: null, noPay: false };

  it('follows who said the cash was paid', () => {
    expect(paymentStatusOf(base)).toBeNull();
    expect(paymentStatusOf({ ...base, completedAt: at })).toBe('driver_only');
    expect(paymentStatusOf({ ...base, completedAt: at, customerPaidAt: at })).toBe('both');
    expect(paymentStatusOf({ ...base, noPay: true })).toBe('not_paid');
    expect(paymentStatusOf({ ...base, noPay: true, cashCheckedAt: at })).toBe('checked');
    expect(paymentStatusOf({ ...base, completedAt: at, cashCheckedAt: at })).toBe('checked');
  });
});

describe('CSV', () => {
  it('quotes formulas, quotes and commas', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('-5')).toBe(`"'-5"`);
    expect(csvCell('Kwame, Jr')).toBe('"Kwame, Jr"');
    expect(csvCell(12.5)).toBe('12.5');
    expect(csvCell(null)).toBe('');
    expect(
      csvText([
        ['a', 'b'],
        [1, 2],
      ]),
    ).toBe('a,b\r\n1,2\r\n');
  });
});

describe('lower driver fees from staff (ARefund)', () => {
  const t = {
    subtotalP: 45_000,
    feeBasisPoints: 1500,
    discountP: 0,
    waitingFeeP: 500,
    lateFeeP: 0,
  };

  it('lowers what the driver owes for the trip, and the driver keeps it', () => {
    expect(netOwedP({ ...t, feeReliefP: 0 })).toBe(owedP(t));
    expect(netOwedP({ ...t, feeReliefP: 2000 })).toBe(4750);
    expect(netKeepP({ ...t, feeReliefP: 2000 })).toBe(keepP(t) + 2000);
    // What the driver keeps and owes still adds up to the cash collected.
    expect(netOwedP({ ...t, feeReliefP: 2000 }) + netKeepP({ ...t, feeReliefP: 2000 })).toBe(
      t.subtotalP + t.waitingFeeP - t.discountP,
    );
  });

  it('comes off a weekly statement with the credit carried in', () => {
    expect(statementAmountP([t, t], 0, 0)).toBe(13_500);
    expect(statementAmountP([t, t], -1000, 2000)).toBe(10_500);
    // A statement holding only a lowering for an already paid week is a credit.
    expect(statementAmountP([], 0, 2000)).toBe(-2000);
  });
});

describe('automatic fee reminders (D-086)', () => {
  const due = new Date('2026-12-14T00:00:00.000Z'); // a Monday
  const on = (day: string) => autoReminderFor(due, new Date(`${day}T09:30:00.000Z`));

  it('reminds the day before, on the day, then on days 1, 3 and 7 late and weekly', () => {
    expect(on('2026-12-12')).toBeNull();
    expect(on('2026-12-13')).toEqual({ late: false });
    expect(on('2026-12-14')).toEqual({ late: false });
    expect(on('2026-12-15')).toEqual({ late: true });
    expect(on('2026-12-16')).toBeNull();
    expect(on('2026-12-17')).toEqual({ late: true });
    expect(on('2026-12-18')).toBeNull();
    expect(on('2026-12-21')).toEqual({ late: true });
    expect(on('2026-12-27')).toBeNull();
    expect(on('2026-12-28')).toEqual({ late: true });
  });
});
