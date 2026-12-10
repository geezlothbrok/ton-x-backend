import { loadingClock, reviewStateOf } from './loading.js';

const rules = { freeLoadingMin: 30, waitingPerMinP: 100 };
const t = (min: number) => new Date(Date.UTC(2026, 11, 10, 9, 0) + min * 60_000);

describe('loadingClock (D-053)', () => {
  it('is nothing before the truck arrives', () => {
    expect(
      loadingClock({ arrivedPickupAt: null, loadingDoneAt: null, loadedAt: null }, null, rules),
    ).toBeNull();
  });

  it('charges whole minutes past the free time, until loading is done', () => {
    const c = loadingClock(
      { arrivedPickupAt: t(0), loadingDoneAt: t(42.9), loadedAt: t(50) },
      t(0),
      rules,
    );
    expect(c?.freeEndsAt).toEqual(t(30));
    expect(c?.paidMin).toBe(12);
    expect(c?.waitingP).toBe(1200);
  });

  it('stops at the start of the trip when the customer never said loading was done', () => {
    const c = loadingClock(
      { arrivedPickupAt: t(0), loadingDoneAt: null, loadedAt: t(35) },
      t(0),
      rules,
    );
    expect(c?.waitingP).toBe(500);
  });

  it('is free inside the free minutes', () => {
    const c = loadingClock(
      { arrivedPickupAt: t(0), loadingDoneAt: null, loadedAt: null },
      t(0),
      rules,
      t(29),
    );
    expect(c?.waitingP).toBe(0);
  });

  it('counts from when the server learned of an arrival sent later', () => {
    const c = loadingClock(
      { arrivedPickupAt: t(0), loadingDoneAt: null, loadedAt: t(45) },
      t(20),
      rules,
    );
    expect(c?.freeEndsAt).toEqual(t(50));
    expect(c?.waitingP).toBe(0);
  });
});

describe('reviewStateOf', () => {
  it('holds reviews with a phone number or e-mail address', () => {
    expect(reviewStateOf('')).toBe('none');
    expect(reviewStateOf('  ')).toBe('none');
    expect(reviewStateOf('Careful and on time')).toBe('published');
    expect(reviewStateOf('Call me on 024 412 3456')).toBe('held');
    expect(reviewStateOf('write to kofi@example.com')).toBe('held');
  });
});
