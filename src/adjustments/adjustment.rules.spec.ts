import {
  amountP,
  cedisWords,
  decideRefusal,
  discountOnP,
  discountsLabel,
  labelFromReason,
  limitsP,
  MAX_DISCOUNT_P,
  needsSecondAdmin,
  type HeldChange,
  type TripMoney,
} from './adjustment.rules.js';

/** GH₵ 450 fare, 15% fee: GH₵ 67.50 owed by the driver. */
const trip = (over: Partial<TripMoney> = {}): TripMoney => ({
  status: 'completed',
  subtotalP: 45_000,
  totalP: 45_000,
  discountP: 0,
  feeBasisPoints: 1500,
  feeReliefP: 0,
  ...over,
});
const held = (kind: HeldChange['kind'], p: number, status: HeldChange['status'] = 'done') => ({
  kind,
  amountP: p,
  status,
});

describe('money change rules (ARefund, D-029, D-032, D-033)', () => {
  it('limits each kind on a delivered trip', () => {
    expect(limitsP(trip(), [], 0)).toEqual({
      discount: 45_000,
      lower_fee: 6750,
      cash_refund: 45_000,
    });
  });

  it('allows only a discount before delivery, and nothing on a cancelled trip', () => {
    expect(limitsP(trip({ status: 'in_transit' }), [], 0)).toEqual({
      discount: 45_000,
      lower_fee: 0,
      cash_refund: 0,
    });
    expect(limitsP(trip({ status: 'cancelled_by_customer' }), [], 0)).toEqual({
      discount: 0,
      lower_fee: 0,
      cash_refund: 0,
    });
  });

  it('a trip closed as not paid has no fee to lower and no cash to refund', () => {
    expect(limitsP(trip({ status: 'disputed' }), [], 0)).toEqual({
      discount: 45_000,
      lower_fee: 0,
      cash_refund: 0,
    });
  });

  it('counts changes already made or waiting, but not declined ones', () => {
    const l = limitsP(
      trip({ feeReliefP: 2000 }),
      [
        held('lower_fee', 2000),
        held('lower_fee', 1000, 'waiting_approval'),
        held('lower_fee', 3000, 'declined'),
        held('cash_refund', 40_000),
        held('cash_refund', 5000, 'declined'),
      ],
      0,
    );
    // GH₵ 67.50 owed, less GH₵ 20 lowered and GH₵ 10 waiting.
    expect(l.lower_fee).toBe(3750);
    expect(l.cash_refund).toBe(5000);
  });

  it('lowers the fee only as far as the driver still owes, after a promo', () => {
    expect(limitsP(trip({ discountP: 5000, totalP: 40_000 }), [], 0).lower_fee).toBe(1750);
    // A promo bigger than the fee: nothing left to lower.
    expect(limitsP(trip({ discountP: 10_000, totalP: 35_000 }), [], 0).lower_fee).toBe(0);
  });

  it('keeps a discount within the most off one trip, after the customer’s other discounts', () => {
    expect(limitsP(trip({ subtotalP: 200_000, totalP: 200_000 }), [], 0).discount).toBe(
      MAX_DISCOUNT_P,
    );
    expect(limitsP(trip(), [], 48_000).discount).toBe(2000);
    expect(limitsP(trip(), [], 60_000).discount).toBe(0);
    // Discounts from this trip count against its fare.
    expect(limitsP(trip(), [held('discount', 44_000)], 0).discount).toBe(1000);
  });

  it('needs a second admin only over GH₵ 500', () => {
    expect(needsSecondAdmin(50_000)).toBe(false);
    expect(needsSecondAdmin(50_001)).toBe(true);
    // The Settings limit (D-066 follow-up); 0 sends every change to a second admin.
    expect(needsSecondAdmin(100_000, 100_000)).toBe(false);
    expect(needsSecondAdmin(100_001, 100_000)).toBe(true);
    expect(needsSecondAdmin(1, 0)).toBe(true);
  });

  it('reads cedi amounts with at most 2 decimals', () => {
    expect(amountP(12.5)).toBe(1250);
    expect(amountP(0.1 + 0.2)).toBe(30);
    expect(amountP(12.555)).toBeNull();
    expect(amountP(0)).toBeNull();
    expect(amountP(-5)).toBeNull();
    expect(amountP(Number.NaN)).toBeNull();
  });

  it('decides once, and never by the person who asked', () => {
    expect(decideRefusal({ status: 'waiting_approval', requestedById: 'a' }, 'b')).toBeNull();
    expect(decideRefusal({ status: 'waiting_approval', requestedById: 'a' }, 'a')).toEqual({
      status: 403,
      code: 'SAME_PERSON',
    });
    expect(decideRefusal({ status: 'done', requestedById: 'a' }, 'b')).toEqual({
      status: 409,
      code: 'ALREADY_DECIDED',
    });
    expect(decideRefusal({ status: 'declined', requestedById: 'a' }, 'a')).toEqual({
      status: 409,
      code: 'ALREADY_DECIDED',
    });
  });

  it('uses all open discounts together, never past the fare', () => {
    expect(discountOnP([2000, 3000], 45_000)).toBe(5000);
    expect(discountOnP([30_000, 30_000], 45_000)).toBe(45_000);
    expect(discountOnP([], 45_000)).toBe(0);
  });

  it('labels discounts for the customer', () => {
    expect(discountsLabel(['Sorry for the late truck'])).toBe('Sorry for the late truck');
    expect(discountsLabel(['a', 'b'])).toBe('2 discounts');
    expect(labelFromReason('  Truck  came late ')).toBe('Truck came late');
    const long = labelFromReason('The truck came two hours late and the goods got wet in the rain');
    expect(long).toHaveLength(40);
    expect(long.endsWith('…')).toBe(true);
  });

  it('writes amounts in cedis', () => {
    expect(cedisWords(50_000)).toBe('GH₵ 500');
    expect(cedisWords(1250)).toBe('GH₵ 12.50');
    expect(cedisWords(120_000)).toBe('GH₵ 1,200');
  });
});
